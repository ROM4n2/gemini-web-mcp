import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string => readFileSync(new URL('../' + rel, import.meta.url), 'utf8');

describe('deployment topology guard (ADR 0004)', () => {
  const compose = read('docker/docker-compose.yml');

  it('keeps the gateway off the host network', () => {
    expect(compose).not.toMatch(/network_mode:\s*host/);
    expect(compose).toMatch(/runner_net/);
    expect(compose).toMatch(/subnet:\s*172\.30\.0\.0\/24/);
  });

  it('exposes 8787 only on loopback and listens inside the container', () => {
    expect(compose).toMatch(/'127\.0\.0\.1:8787:8787'/);
    expect(compose).toMatch(/HOST:\s*'0\.0\.0\.0'/);
  });

  it('relays only the runner port into the dedicated network', () => {
    const relay = read('scripts/install-socat-relay.sh');
    expect(relay).toMatch(/172\.30\.0\.1/);
    expect(relay).toMatch(/TCP:\$UPSTREAM|127\.0\.0\.1:9000/);
    expect(relay).toMatch(/NoNewPrivileges=yes/);
    // 宿主 ufw 默认 deny incoming：必须按专用网桥接口放行，否则网关自己也被拒
    expect(relay).toMatch(/ufw allow in on "\$IFACE" to "\$LISTEN_IP" port "\$LISTEN_PORT"/);
  });
});
