# ADR 0003 — OAuth 令牌生命周期：refresh 轮换与持久化

- Status: Accepted
- Date: 2026-12-09

## Context

线上 Gemini 连接器的 access token 每小时过期。授权服务器元数据声明
`grant_types_supported: ['authorization_code', 'refresh_token']`，但 `POST /oauth/token` 只接受
`authorization_code`，因此客户端每次刷新都收到 `400 unsupported_grant_type`（线上实测日志
`[oauth] token error: unsupported_grant_type (only authorization_code)`），连接器每小时中断一次。

同时，`createOAuthStore()` 的 clients/codes/tokens 全部保存在进程内存中：容器每次重建
（部署、崩溃重启）都会让已授权的连接器失效，需要人工重新走一遍浏览器授权。

## Decision

1. **实现 refresh_token grant**（RFC 6749 §6）。响应形状与 authorization_code 一致：
   `access_token` / `refresh_token` / `token_type=Bearer` / `expires_in=3600` / `scope`。
2. **公共客户端必须轮换**（RFC 9700 §2.2.2 MUST：sender-constrained 或 rotation）。每次刷新
   签发新的 access + refresh，二者同属一个 `family`。
3. **重放检测**：被消费的 refresh 记录保留为墓碑（`consumedAt`），不物理删除。
   - 消费后 30s 内再次使用 → `invalid_grant`，**不**吊销家族（容忍客户端并发重试/网络重发）。
   - 超过 30s 再次使用 → `revokeFamily()` 并返回 `invalid_grant`（视为泄露）。
4. **校验顺序**：记录存在且为 refresh → 未过期 → client_id 匹配（提供时）→ resource 匹配（提供时）
   → 墓碑检查。缺省 `resource` 取服务端默认值（Gemini 不保证发送 resource）。
5. **元数据与实现一致**：`grant_types_supported` 声明的每一种 grant 都必须真正可用；测试
   `advertises exactly the grant types it implements` 锁定该不变量（本 ADR 的起因就是两处漂移）。
6. **持久化**（M2 实施）：`better-sqlite3` 落到 `${DATA_DIR}/oauth.db`，表 clients / auth_codes /
   tokens（含 family、type、expires_at、consumed_at）；读取时惰性清理过期记录，WAL 模式。
   `createApp` 的 `deps.store` 注入点保持不变，内存实现继续用于测试。

## Implementation notes (M2)

- 表：`oauth_clients` / `oauth_codes` / `oauth_tokens`，文件 `${DATA_DIR}/oauth.db`，WAL。
- 结构：内存 Map 为**读路径事实源**、磁盘为**持久真源**；写操作后在同一事务内整表替换落盘（单进程、写频率 = 每小时级，量级 ~KB）。
- 启动：`WHERE expires_at >= now()` 载入，过期记录天然不进内存；每次写盘前再按 `expiresAt < now` 清理（遵守上面的墓碑不变式）。
- 注入点：`createApp({ store })` 不变，测试既可用内存实现也可用 `createPersistentOAuthStore(':memory:')`。
- **抛错也要落盘**：所有写方法用 `try { ... } finally { persist() }`，因此“检测到重放→吊销家族→抛
  `invalid_grant`”的路径同样持久化（否则容器重建后泄露的家族会复活）。
- **落盘失败以磁盘为准**：`persist()` 内部 catch 到写失败时用 `loadState` 重载内存，杜绝内存与磁盘分叉。
- **code 只在兑换成功时消费**：失败（PKCE/redirect/resource 校验）不烧码，避免“内存已删、磁盘仍在”的重启复活。
- `close()` 后所有写方法抛错且不改内存（`guard()`）。

## Alternatives considered

- **只删掉元数据里的 refresh_token**：改动最小，但客户端仍每小时断线，且要假设客户端能优雅降级 ——
  实际不会；等于把“协议错误”换成“能力缺失”。
- **实现但不轮换**（长期 refresh 反复使用）：实现更短，但违反 RFC 9700 §2.2.2 对公共客户端的 MUST，
  且令牌一旦泄露无法通过重放发现。
- **refresh token 只放内存**（不持久化）：M4 部署与 M5 重启都会让全部连接器失效，运维每次都要人工重新授权。

## Consequences

- 正面：连接器可 24/7 自动续期；重放可检测；重建容器不再需要重新授权（M2 完成后）。
- 负面：多了一张表与一个 SQLite 文件在 `DATA_DIR`，需要随卷备份/保留；30s 宽限期内的重放不吊销家族，
  是一个有意的安全性与可用性折中（窗口极短，且重放方仍需持有完整 refresh 值）。
- 运维：`OAUTH_SIGNING_SECRET` 轮换仍会吊销全部管理员会话；refresh token 本身不受影响，
  但 `oauth.db` 删除等同于吊销全部令牌。

## Known limitations（有意的取舍，勿在实现中“顺手”改掉）

1. **宽限期重放不幂等**：30s 内重放同一 refresh 返回 `invalid_grant`，不重发已签发的令牌对（避免把明文
   令牌写进墓碑）。因此“客户端没收到响应后立刻重试”会失败，只能重新授权；这是可用性换安全性的取舍。
   若要幂等，必须接受墓碑里保存明文令牌或其加密副本。
2. **墓碑清理不变式（M2 必须遵守）**：清理过期记录时**不得删除** `expiresAt` 尚未到期的墓碑记录，
   否则重放检测会退化为 `unknown refresh token`，从而丢失家族吊销能力。只允许清理
   `expiresAt < now()` 的记录（此时 refresh 本身已过期，重放无论如何都是 `invalid_grant`）。
3. **不支持 scope 缩窄**：refresh 请求携带更窄 `scope` 时静默沿用原 scope（RFC 6749 §6 允许客户端请求，
   但本实现不收窄也不报错）。不存在权限放宽风险，只是未实现缩窄。
4. **authorization_code 兑换是单次落盘**：`store.exchangeCode()` 在同一个 `finally` 里完成“消费 code +
   签发令牌”，不存在“code 已消费、令牌未落盘”的中间态。
5. **`/oauth/revoke` 收到 access token 也会吊销**：只要 token 值在表中（access 或 refresh），就按其
   `family` 整族吊销（RFC 7009 允许 MAY 行为）。这是有意的“一把钥匙作废整串”语义。
