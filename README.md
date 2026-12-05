# Giveconomy Balance Aggregator

## 1. Project Overview

### Purpose

The Giveconomy Balance Aggregator is a NestJS-based service that records and tracks token balances across the Giveth ecosystem. It serves as a central component for tracking and token balances across different networks and protocols and single source of truth fot GIV token balances at a given timestamp.
This service is used to power the Giveconomy website and provide accurate and up-to-date information about the token balances of GIV token across different networks and protocols, per account addresses, at any given timestamp.

### Key Features

- Token balance tracking and aggregation
- Multi-network support
- Subgraph integration for blockchain data
- Database persistence for historical data
- Time range and block range based queries supported

### Live Links

- Production: [Coming Soon]
- Staging: [Coming Soon]

## 2. Architecture Overview

### System Diagram

```mermaid
graph TD
    A[Balance Aggregator API] --> B[Token Balance Module]
    C[Fetch State Module]
    D[Subgraph Module]
    E[Data Fetcher Module]
    F[Database]
    B --> F
    C --> F
    E --> C
    E --> D
    E --> B

```

### Tech Stack

- **Backend Framework**: NestJS
- **Database**: PostgreSQL
- **ORM**: TypeORM
- **API Documentation**: Swagger
- **Testing**: Jest
- **Containerization**: Docker

### Data Flow

1. Data is fetched from various sources including subgraphs and blockchain networks
2. Data is processed and normalized in the respective modules
3. Processed data is stored in the PostgreSQL database
4. API endpoints provide access to the aggregated data

## 3. Getting Started

### Prerequisites

- Node.js 18.x
- PostgreSQL 12+
- Docker
- npm or yarn

### Installation Steps

1. Clone the repository:

   ```bash
   git clone https://github.com/giveth/giveconomy-balance-aggregator.git
   cd giveconomy-balance-aggregator
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Set up the database:
   ```
   docker compose -f docker/docker-compose-local-postgres.yml up -d
   ```

### Configuration

#### Environment Variables

Environment variables are stored in the `config` directory and includes database credentials and blockchain configuration.

```
DATABASE_HOST=localhost
DATABASE_PORT=5532
DATABASE_USER=postgres
DATABASE_PASSWORD=postgres
DATABASE_NAME=balance-aggregator

SUBGRAPH_PAGINATION_LIMIT=5000
SUBGRAPH_API_KEY=
SUBGRAPH_API_KEY_HOSTS=

DISCORD_BOT_TOKEN=
DISCORD_ALERT_CHANNEL_ID=
DISCORD_ALERT_MENTION_ROLE_IDS=
DISCORD_ALERT_MENTION_USER_IDS=
DISCORD_ALERT_SOURCE_LABEL=

BLOCKCHAIN_CONFIG_FILE_NAME=test.yaml
```

`BLOCKCHAIN_CONFIG_FILE_NAME` is the name of the file in the `config/blockchain` directory that contains the blockchain configuration.

`DISCORD_BOT_TOKEN` and `DISCORD_ALERT_CHANNEL_ID` send the guard's problems to
a Discord channel as v6-core's Discord bot: set them to the same bot token and
alert channel id as v6-core. Alerts are off unless both are set. The aggregator
only posts messages through Discord's REST API and never logs the bot in, so it
doesn't interfere with v6-core's own bot connection. It alerts:

- a subgraph page refused for a negative balance: an error, with the network,
  fetch id, the first offending wallet with its block, time and balances, and
  how many fetches in a row were refused;
- a page stored with balances that don't add up: a warning with the same
  details;
- a network getting past a refused page again: one "recovered" note (a
  warning gets none, as the rows stay stored).

Each kind of problem alerts at most once per network every 30 minutes, so a
problem that persists re-alerts every 30 minutes. After a "recovered" note a
new refusal alerts at once; the "recovered" note itself is limited to one per
network every 30 minutes, which bounds a network that keeps flapping. Alerts are held in memory, so a
restart can repeat one. A failed delivery (5 s timeout, or Discord rate
limiting) is only logged, not retried. The bot token is a secret: it is never
logged or put in an alert.
`DISCORD_ALERT_MENTION_ROLE_IDS` and `DISCORD_ALERT_MENTION_USER_IDS` (same as
in v6-core) are comma-separated lists of role and user ids to @mention on
errors (not on warnings or recoveries); entries that aren't ids are ignored.
`DISCORD_ALERT_SOURCE_LABEL` names the deployment in each alert's footer, e.g.
`balance-aggregator prod`.

`SUBGRAPH_API_KEY` is required for any subgraph hosted on The Graph's
decentralised gateway (`gateway.thegraph.com`), which rejects unauthenticated
queries. It is sent as `Authorization: Bearer <key>`. Leave it blank if every
configured subgraph is self-hosted; a single network can override it with its
own `subgraphApiKey`.

`SUBGRAPH_API_KEY_HOSTS` limits where that shared key may be sent, comma
separated; it defaults to `gateway.thegraph.com` and
`gateway-arbitrum.network.thegraph.com`. A deployment typically mixes
gateway-hosted subgraphs with Studio- or self-hosted ones, and only the gateway
needs the credential, so the shared key is attached only when the request's host
is on this list. A per-network `subgraphApiKey` is an explicit operator choice
and is always sent.

Two related safeguards: the key is never sent over a non-HTTPS URL (the request
fails instead), and keys are redacted from logs and error messages — both the
`subgraphApiKey` field and a key embedded in a URL as
`/api/<key>/subgraphs/...`, which is the form the gateway also accepts.

Copy the `example.env` file to config directory and rename it to `production.env` or `development.env` based on your environment. `development.env` is used by default, unless the NODE_ENV is set to `production`.

#### Blockchain Configuration

Blockchain configuration is stored in the `config/blockchain` directory and includes the network name, token (GIV) contract address, subgraph url and fetch interval.

```yaml
networks:
  - name: test-network
    network: 1
    contractAddress: '0x1111111111111111111111111111111111111111'
    subgraphUrl: 'https://api.thegraph.com/subgraphs/name/giveth/test'
    fetchInterval: 5000
  - name: test-graphql
    contractAddress: '0x31a5aea76af79f592a3a3f46a9f6cb118990433b'
    subgraphUrl: 'https://api.thegraph.com/subgraphs/name/giveth/giveth-economy-xdai-staging'
    fetchInterval: 5000
```

`subgraphApiKey` is optional per network and overrides `SUBGRAPH_API_KEY` for
that network only. A gateway-hosted network looks like this — the
`contractAddress` is the GIVpower **unipool (LM)** contract for that chain, not
the GIV token:

```yaml
  - name: optimism-mainnet
    network: 10
    contractAddress: '0x301C739CF6bfb6B47A74878BdEB13f92F13Ae5E7'
    subgraphUrl: 'https://gateway.thegraph.com/api/subgraphs/id/zyoJAUh2eGLEbEkBqESDD497qHLGH1YcKH9PBEMnWjM'
    fetchInterval: 5000
    # subgraphApiKey: '...'   # falls back to SUBGRAPH_API_KEY when omitted
```

Note that `/fetch-state/least-indexed-block-timestamp` returns the MINIMUM
across every configured network, and consumers use it to decide whether a
point-in-time balance can be trusted yet. One network that cannot sync therefore
holds back every consumer, so remove networks whose subgraph is retired rather
than leaving them configured and failing.

## 4. Usage Instructions

### Running the Application

- Development mode:
  ```bash
  npm run start:dev
  ```
- Production mode:
  ```bash
  npm run build
  npm run start:prod
  ```

### Common Tasks

- Code formatting:
  ```bash
  npm run format
  ```
- Linting:
  ```bash
  npm run lint
  ```

### Re-syncing a network

The aggregator resumes each network from its saved position, even when the network's `subgraphUrl` changes. If a subgraph served wrong data and has been re-deployed with corrected data, re-read that network from the start. Otherwise wallets that never move again keep their wrong balances.

Run it against the same database as the service. In production, run it inside the running container, where `dist/` is already built; locally, run `npm run build` first. The script picks the database from `NODE_ENV` like the service, prints which one it targets, and never changes the schema.

The flag is acted on within seconds, using the subgraph URL the service loaded at boot. So, in order:

1. Deploy the corrected `subgraphUrl` and restart the service.
2. Pause the GIVeconomy snapshot fill (`DISABLE_FILL_SNAPSHOT_BALANCE_JOB=true`), or run step 3 right after a fill run finishes. A fill already running when the balances are wiped can store zero or partial balances for good.
3. Request the re-sync:

   ```bash
   npm run resync:request -- 10    # one or more network ids, e.g. 10 = Optimism
   ```

4. Once the network has caught up, re-enable the snapshot fill.

The service keeps running throughout. The network's agent deletes that network's stored balances and re-reads it from the beginning. While it catches up:

- `fetch-state/least-indexed-block-timestamp` is the minimum over all active networks, so it stays behind for every network, not just the re-synced one.
- Latest-balance reads for that network only reflect the history re-read so far.

## 5. Deployment Process

### Environments

- Development
- Production

### Deployment Steps

1. Build the Docker image:

   ```bash
   docker build -t giveconomy-balance-aggregator .
   ```

2. Run the container:
   ```bash
   docker run -p 3000:3000 giveconomy-balance-aggregator
   ```

### CI/CD Integration

The project uses GitHub Actions for CI/CD. Workflows are defined in the `.github/workflows` directory.

## 6. Troubleshooting

### Common Issues

1. **Database Connection Issues**

   - Verify database credentials in env file in config directory
   - Check if PostgreSQL is running
   - Ensure database exists and is accessible

2. **Build Failures**

   - Clear node_modules and reinstall dependencies
   - Check TypeScript compilation errors
   - Verify all environment variables are set

3. **Balances are not updated**
   - Check if the blockchain configuration is correct
   - Check if the subgraph is up and doesn't lag behind
   - Check if the fetch interval is correct
   - Check if the data is being fetched correctly

4. **`Subgraph returned N negative balance(s)` or `... don't add up` messages**
   - A staked balance can't be negative, so a subgraph page with a negative balance is refused: nothing of it is stored and the same page is retried on the next fetch (pages saved earlier in the same fetch are kept). An occasional error means the gateway routed that query to a faulty indexer and clears once a healthy one answers. If it repeats, the subgraph itself is broken: that network stops advancing, which also holds back `least-indexed-block-timestamp` and so the GIVpower snapshot fill for every network.
   - Each balance change should continue the wallet's stored history (previous balance + amount = new balance). Changes that don't add up are stored as returned, with a warning. Query the subgraph for the logged wallet: if the subgraph is wrong, wait for it to be fixed; if the stored balances are wrong, re-sync that network (see "Re-syncing a network").
   - Each message is logged in full when it first appears or its details change; while the same one repeats, a line with the count follows about once a minute.

### Logs and Debugging

- Development logs are available in the console
- Production logs can be accessed through Docker:
  ```bash
  docker logs <container_id>
  ```
- Enable debug mode:
  ```bash
  npm run start:debug
  ```
