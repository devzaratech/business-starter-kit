# VPS Docker Compose Deployment

The lean deployment profile is intended for low-cost VPS environments.

## Target Services

- PostgreSQL
- Redis (optional)
- SeaweedFS
- n8n (optional)
- Spring Boot API
- NodeJS integration service
- Web application
- Reverse proxy

## Start Local Infrastructure

The default (lean) startup brings up only PostgreSQL and SeaweedFS:

```bash
cp .env.example .env
docker compose -f infra/compose/docker-compose.vps.yml up -d
```

## Optional Services

Redis and n8n do not start by default. No bundled application needs them.

```bash
make up PROFILES="redis n8n"
```

For environments started with `make deploy-<env>`, set `COMPOSE_PROFILES=redis,n8n`
in the env file instead. A `--profile` flag replaces that list, so with flags name
every profile you want.

Check the license of the version you run:

| Service | License |
|---|---|
| Redis | Up to 7.2: BSD-3-Clause. 7.4: RSALv2 or SSPLv1. 8 and later: RSALv2, SSPLv1 or AGPLv3 ([source](https://redis.io/legal/licenses/)). The `redis:7-alpine` tag can move to 7.4. |
| n8n | Sustainable Use License, which is not open source and limits commercial use. Files marked `.ee.` need an enterprise license ([source](https://docs.n8n.io/n8n-community-license)). |
| MongoDB (separate [profile](../database/mongodb-optional-profile.md)) | SSPLv1, which is not OSI-approved ([source](https://www.mongodb.com/legal/licensing/server-side-public-license/faq)). |

### Upgrading an existing environment

Redis and n8n used to start by default. If an environment uses them, add
`COMPOSE_PROFILES` to its env file **before** the next deployment. Otherwise
Compose stops managing them, and their containers may be left running without
updates or be removed. Their named volumes are not deleted.

## Start the Full Stack (Apps Included)

To also build and run the application services behind the Caddy reverse proxy,
enable the `apps` profile:

```bash
docker compose -f infra/compose/docker-compose.vps.yml --profile apps up -d
# or simply:
make up-full
```

With the full stack running, the reverse proxy exposes everything on port 80:

- `http://localhost/` → web application
- `http://localhost/api/` → Spring Boot API
- `http://localhost/api/node/` → Node integration service


## Environment-Specific Deployment

For environment-aware deployments, create a real runtime env file from the
matching template and replace every placeholder before deploying:

```bash
make env-dev
nano config/env/.env.dev
make validate-env ENV_FILE=config/env/.env.dev
make deploy-dev
```

Production deploys are guarded:

```bash
make env-prod
nano config/env/.env.prod
make validate-env ENV_FILE=config/env/.env.prod
make deploy-prod CONFIRM_PROD_DEPLOY=yes
```

Do not deploy with `config/env/*.example` files outside disposable local tests.

## Stop Infrastructure

```bash
docker compose -f infra/compose/docker-compose.vps.yml --profile apps --profile redis --profile n8n down
```

## Healthchecks

PostgreSQL, Redis (when enabled) and the application services define healthchecks, and startup
ordering uses dependency conditions so dependent services wait for healthy ones.

## Production Notes

Before production use:

- Replace all default passwords.
- Disable public ports for private services.
- Put administration services behind a private network or VPN.
- Use TLS at the reverse proxy layer.
- Configure backups.
- Configure log retention.
- Define tenant isolation strategy.


## Port Convention

The VPS Compose stack uses environment-driven host ports and bind addresses. See [Port Convention](../environments/port-convention.md) before running multiple environments on the same VPS. Administrative services bind to localhost by default and should be reached through private access paths.
