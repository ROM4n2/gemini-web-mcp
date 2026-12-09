# syntax=docker/dockerfile:1
# 单阶段镜像：git/ripgrep/bubblewrap 与构建器、构建源码放在同一层链里，
# 构建完成后在同一层删除源代码与 devDependencies —— 避免任何用户（含 gateway）读到源码或构建链。
FROM node:22-bookworm-slim

ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    HUSKY=0

WORKDIR /app

# 构建期依赖（git/ripgrep/bwrap）+ 构建 + 清理必须放在同一个 RUN chained layer 内
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ripgrep bubblewrap build-essential python3 \
 && npm ci --no-audit --no-fund \
 && node node_modules/typescript/bin/tsc -p tsconfig.build.json \
 && npm prune --omit=dev --no-audit --no-fund \
 && rm -rf src tsconfig.json /root/.npm /var/lib/apt/lists/* \
 && npm cache clean --force

# dist 与 node_modules 归 root 所有（go-w）：gateway 进程无法篡改自身代码
RUN useradd -u 1001 -m gateway \
 && mkdir -p /data/artifacts /workspaces \
 && chown -R gateway:gateway /data /workspaces /app \
 && chown -R root:root /app/dist /app/node_modules \
 && chmod -R go-w /app/dist /app/node_modules

COPY --chmod=0755 docker/entrypoint.sh /usr/local/bin/entrypoint.sh
# 运行期才切到 production（构建期必须保留 devDeps）
ENV NODE_ENV=production

USER gateway
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["/usr/local/bin/entrypoint.sh"]