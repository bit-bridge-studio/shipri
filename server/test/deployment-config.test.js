import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

function readRepoFile(relativePath) {
  return readFileSync(new URL(`../../${relativePath}`, import.meta.url), 'utf8');
}

describe('BE-5 reproducible Docker and deployment configuration', () => {
  test('removes committed placeholder secrets from Coturn and Compose configurations', () => {
    const turnConf = readRepoFile('coturn/turnserver.conf');
    const standaloneCompose = readRepoFile('docker-compose.yml');
    const prodCompose = readRepoFile('docker-compose.prod.yml');
    const envExample = readRepoFile('server/.env.example');

    for (const content of [turnConf, standaloneCompose, prodCompose, envExample]) {
      expect(content).not.toContain('your_super_secret_here');
      expect(content).not.toMatch(/^\s*static-auth-secret\s*=/m);
      expect(content).not.toMatch(/TURN_SHARED_SECRET\s*=\s*[A-Za-z0-9+/=_-]{8,}/);
    }

    expect(standaloneCompose).toMatch(/--static-auth-secret=\$\{TURN_SHARED_SECRET/);
  });

  test('omits obsolete Compose version field and defines service healthchecks and dependency readiness', () => {
    const standaloneCompose = readRepoFile('docker-compose.yml');
    const prodCompose = readRepoFile('docker-compose.prod.yml');

    expect(standaloneCompose).not.toMatch(/^\s*version:/m);
    expect(prodCompose).not.toMatch(/^\s*version:/m);

    for (const composeText of [standaloneCompose, prodCompose]) {
      expect(composeText).toContain('healthcheck:');
      expect(composeText).toContain('/health');
      expect(composeText).toContain('condition: service_healthy');
      expect(composeText).toContain('TRUST_PROXY=');
      expect(composeText).toContain('REQUIRE_ROOM_AUTH=');
      expect(composeText).toContain('MAX_ROOMS=');
      expect(composeText).toContain('ROOM_IDLE_TTL_MS=');
      expect(composeText).toContain('ROOM_MAX_LIFETIME_MS=');
      expect(composeText).toContain('ROOM_CREATE_RATE_LIMIT_MAX=');
      expect(composeText).toContain('TURN_SHARED_SECRET=${TURN_SHARED_SECRET:-}');
    }
  });

  test('builds server and client images reproducibly from package lockfiles with non-root server runtime', () => {
    const serverDockerfile = readRepoFile('server/Dockerfile');
    const clientDockerfile = readRepoFile('client/Dockerfile');

    expect(serverDockerfile).toContain('COPY package.json package-lock.json ./');
    expect(serverDockerfile).toContain('RUN npm ci --omit=dev');
    expect(serverDockerfile).toContain('USER node');
    expect(serverDockerfile).not.toContain('--only=production');

    expect(clientDockerfile).toContain('COPY package.json package-lock.json ./');
    expect(clientDockerfile).toContain('RUN npm ci');
  });

  test('synchronizes server/.env.example and Caddyfile headers for staging and production', () => {
    const envExample = readRepoFile('server/.env.example');
    const caddyfile = readRepoFile('Caddyfile');

    expect(envExample).toContain('TRUST_PROXY=');
    expect(envExample).toContain('REQUIRE_ROOM_AUTH=');
    expect(envExample).toContain('MAX_ROOMS=');
    expect(envExample).toContain('ROOM_IDLE_TTL_MS=');
    expect(envExample).toContain('ROOM_MAX_LIFETIME_MS=');
    expect(envExample).toContain('ROOM_CLEANUP_INTERVAL_MS=');
    expect(envExample).toContain('ROOM_CREATE_RATE_LIMIT_MAX=');
    expect(envExample).toContain('ROOM_CREATE_RATE_LIMIT_WINDOW_MS=');
    expect(envExample).toContain('TURN_CREDENTIAL_TTL_SECONDS=');
    expect(envExample).toContain('REQUIRE_TURN=');

    expect(caddyfile).toContain('{$CADDY_SITE_ADDRESS:poc.shipri.app}');
    expect(caddyfile).toContain('{$SHIPRI_ENV_HEADER:poc-staging}');
    expect(caddyfile).toContain('{$SHIPRI_ROBOTS_HEADER:noindex, nofollow}');
    expect(caddyfile).toContain('reverse_proxy /socket.io/* server:5001');
    expect(caddyfile).toContain('reverse_proxy /health server:5001');
    expect(caddyfile).toContain('reverse_proxy /ready server:5001');
    expect(caddyfile).toContain('respond /metrics 404');
  });

  test('synchronizes /ready routing, /metrics isolation, and environment headers across Nginx, Dockerfile, and docker-compose.prod.yml', () => {
    const caddyfile = readRepoFile('Caddyfile');
    const nginxConf = readRepoFile('client/nginx.conf');
    const clientDockerfile = readRepoFile('client/Dockerfile');
    const prodCompose = readRepoFile('docker-compose.prod.yml');

    expect(caddyfile).toContain('reverse_proxy /ready server:5001');
    expect(caddyfile).toContain('respond /metrics 404');

    expect(nginxConf).toContain('location = /ready');
    expect(nginxConf).toContain('proxy_pass http://shipri-server:5001/ready;');
    expect(nginxConf).not.toContain('http://server:5001');
    expect(nginxConf).toContain('location = /metrics');
    expect(nginxConf).toContain('return 404;');
    expect(nginxConf).toContain('${SHIPRI_ENV_HEADER}');
    expect(nginxConf).toContain('${SHIPRI_ROBOTS_HEADER}');

    expect(clientDockerfile).toContain('ENV SHIPRI_ENV_HEADER=poc-staging');
    expect(clientDockerfile).toContain(
      'ENV SHIPRI_ROBOTS_HEADER="noindex, nofollow"',
    );
    expect(clientDockerfile).toContain('ENV NGINX_ENVSUBST_FILTER=^SHIPRI_');
    expect(clientDockerfile).toContain(
      'COPY nginx.conf /etc/nginx/templates/default.conf.template',
    );

    expect(prodCompose).toContain(
      'SHIPRI_ENV_HEADER=${SHIPRI_ENV_HEADER:-poc-staging}',
    );
    expect(prodCompose).toContain(
      'SHIPRI_ROBOTS_HEADER=${SHIPRI_ROBOTS_HEADER:-noindex, nofollow}',
    );
  });

  test('serializes production deploy workflow runs and excludes build bloat via dockerignore', () => {
    const deployWorkflow = readRepoFile('.github/workflows/deploy.yml');
    const clientDockerfile = readRepoFile('client/Dockerfile');
    const clientDockerignore = readRepoFile('client/.dockerignore');
    const serverDockerignore = readRepoFile('server/.dockerignore');

    expect(deployWorkflow).toContain('workflow_dispatch:');
    expect(deployWorkflow).toMatch(
      /concurrency:\s*\n\s*group:\s*deploy-production\s*\n\s*cancel-in-progress:\s*false/,
    );
    expect(deployWorkflow).toContain('script_stop: true');
    expect(deployWorkflow).toContain('git pull --ff-only origin main');
    expect(deployWorkflow).toContain(
      'docker compose -f docker-compose.prod.yml up -d --build --remove-orphans',
    );

    expect(clientDockerfile).toContain('ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1');

    for (const entry of [
      'node_modules',
      'dist',
      'test',
      'e2e',
      'test-results',
      'playwright-report',
      '.env',
    ]) {
      expect(clientDockerignore).toMatch(
        new RegExp(`^${entry.replace('.', '\\.')}$`, 'm'),
      );
    }

    for (const entry of ['node_modules', 'test', '.env']) {
      expect(serverDockerignore).toMatch(
        new RegExp(`^${entry.replace('.', '\\.')}$`, 'm'),
      );
    }
  });

  test('isolates optional self-hosted Umami and PostgreSQL behind analytics profile with zero hardcoded secrets (#164)', () => {
    const standaloneCompose = readRepoFile('docker-compose.yml');
    const prodCompose = readRepoFile('docker-compose.prod.yml');
    const clientEnvExample = readRepoFile('client/.env.example');
    const serverEnvExample = readRepoFile('server/.env.example');

    for (const template of [
      standaloneCompose,
      prodCompose,
      clientEnvExample,
      serverEnvExample,
    ]) {
      expect(template).not.toMatch(
        /(?:UMAMI_DB_PASSWORD|UMAMI_APP_SECRET)\s*=\s*(?!\$\{)[A-Za-z0-9+/=_-]{4,}/,
      );
    }

    for (const composeText of [standaloneCompose, prodCompose]) {
      expect(composeText).toContain('umami-db:');
      expect(composeText).toContain('image: postgres:16-alpine');
      expect(composeText).toContain('umami:');
      expect(composeText).toContain(
        'image: ghcr.io/umami-software/umami:postgresql-latest',
      );
      expect(composeText).toMatch(/umami_db_data:\s*(?:\n|$)/);
      expect(composeText).toContain('UMAMI_DB_USER');
      expect(composeText).toContain('UMAMI_DB_PASSWORD');
      expect(composeText).toContain('UMAMI_DB_NAME');
      expect(composeText).toContain('UMAMI_APP_SECRET');

      const umamiDbBlock =
        /  umami-db:\s*\n([\s\S]*?)\n  umami:/.exec(composeText)?.[1] ?? '';
      expect(umamiDbBlock).not.toBe('');
      expect(umamiDbBlock).toMatch(/profiles:\s*\n\s+- analytics/);
      expect(umamiDbBlock).toContain('umami_db_data:/var/lib/postgresql/data');
      expect(umamiDbBlock).toContain('pg_isready');
      expect(umamiDbBlock).toContain('shipri-network');
      expect(umamiDbBlock).not.toContain('nginx-proxy');
      expect(umamiDbBlock).not.toMatch(/^\s*ports:/m);

      const umamiBlock =
        /  umami:\s*\n([\s\S]*?)(?:\nvolumes:|\nnetworks:|$)/.exec(
          composeText,
        )?.[1] ?? '';
      expect(umamiBlock).not.toBe('');
      expect(umamiBlock).toMatch(/profiles:\s*\n\s+- analytics/);
      expect(umamiBlock).toMatch(/umami-db:\s*\n\s+condition: service_healthy/);
      expect(umamiBlock).toContain('/api/heartbeat');
      expect(umamiBlock).toMatch(/expose:\s*\n\s+- "3000"/);
      expect(umamiBlock).not.toMatch(/^\s*ports:/m);
      expect(umamiBlock).toContain('shipri-network');
    }

    const prodUmamiBlock =
      /  umami:\s*\n([\s\S]*?)(?:\nvolumes:|\nnetworks:|$)/.exec(
        prodCompose,
      )?.[1] ?? '';
    expect(prodUmamiBlock).toContain('nginx-proxy');
  });

  test('emits strict HTTP security headers and configurable CSP across Nginx, Caddy, Dockerfile, and Compose (#171)', () => {
    const nginxConf = readRepoFile('client/nginx.conf');
    const caddyfile = readRepoFile('Caddyfile');
    const clientDockerfile = readRepoFile('client/Dockerfile');
    const standaloneCompose = readRepoFile('docker-compose.yml');
    const prodCompose = readRepoFile('docker-compose.prod.yml');

    const requiredCspDirectives = [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "frame-src 'none'",
      "form-action 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      "worker-src 'self' blob:",
      "connect-src 'self' https: wss:",
    ];

    expect(nginxConf).toContain('add_header Content-Security-Policy "${SHIPRI_CSP_HEADER}" always;');
    expect(nginxConf).toContain('add_header X-Frame-Options "DENY" always;');
    expect(nginxConf).toContain('add_header X-Content-Type-Options "nosniff" always;');
    expect(nginxConf).toContain('add_header Referrer-Policy "no-referrer" always;');
    expect(nginxConf).toContain('add_header Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()" always;');

    const locationBlocks = nginxConf.split('location ').slice(1);
    for (const block of locationBlocks) {
      expect(block).not.toContain('add_header');
    }

    expect(caddyfile).toContain('Content-Security-Policy "{$SHIPRI_CSP_HEADER:');
    expect(caddyfile).toContain('X-Frame-Options "DENY"');
    expect(caddyfile).toContain('X-Content-Type-Options "nosniff"');
    expect(caddyfile).toContain('Referrer-Policy "no-referrer"');
    expect(caddyfile).toContain('Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()"');

    for (const fileText of [caddyfile, clientDockerfile, standaloneCompose, prodCompose]) {
      expect(fileText).toContain('SHIPRI_CSP_HEADER');
      for (const directive of requiredCspDirectives) {
        expect(fileText).toContain(directive);
      }
    }
  });

  test('forwards anti-DoS rate-limit and connection-cap env vars in both Compose files and server/.env.example (#172)', () => {
    const standaloneCompose = readRepoFile('docker-compose.yml');
    const prodCompose = readRepoFile('docker-compose.prod.yml');
    const serverEnvExample = readRepoFile('server/.env.example');

    for (const envName of [
      'ROOM_JOIN_RATE_LIMIT_MAX=',
      'ROOM_JOIN_RATE_LIMIT_WINDOW_MS=',
      'MAX_CONNECTIONS_PER_IP=',
      'NEARBY_LIST_RATE_LIMIT_MAX=',
      'NEARBY_VISIBILITY_RATE_LIMIT_MAX=',
      'ICE_GET_RATE_LIMIT_MAX=',
      'SIGNAL_FORWARD_RATE_LIMIT_MAX=',
      'RATE_LIMIT_MAX_ENTRIES=',
    ]) {
      expect(standaloneCompose).toContain(envName);
      expect(prodCompose).toContain(envName);
      expect(serverEnvExample).toContain(envName);
    }
  });

  test('defines GitHub Actions CI workflow covering server, client, and Compose profiles (#174)', () => {
    const ciWorkflow = readRepoFile('.github/workflows/ci.yml');

    expect(ciWorkflow).toContain('pull_request:');
    expect(ciWorkflow).toContain('push:');
    expect(ciWorkflow).toContain('branches:');
    expect(ciWorkflow).toContain('- main');
    expect(ciWorkflow).toContain('contents: read');
    expect(ciWorkflow).toContain('cancel-in-progress: true');

    expect(ciWorkflow).toContain('working-directory: server');
    expect(ciWorkflow).toContain('npm run check');
    expect(ciWorkflow).toContain('working-directory: client');
    expect(ciWorkflow).toContain('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1"');
    expect(ciWorkflow).toContain('npm ci');
    expect(ciWorkflow).toContain('npm test');
    expect(ciWorkflow).toContain('npm run build');

    expect(ciWorkflow).toContain('docker compose -f docker-compose.yml config -q');
    expect(ciWorkflow).toContain('docker compose -f docker-compose.yml --profile turn config -q');
    expect(ciWorkflow).toContain('docker compose -f docker-compose.yml --profile analytics config -q');
    expect(ciWorkflow).toContain('docker compose -f docker-compose.prod.yml config -q');
    expect(ciWorkflow).toContain('docker compose -f docker-compose.prod.yml --profile turn config -q');
    expect(ciWorkflow).toContain('docker compose -f docker-compose.prod.yml --profile analytics config -q');
  });
});
