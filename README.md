# @palisadeinc/typescript-sdk

Palisade TypeScript SDK: a typed client for the Palisade public API, generated
from the published OpenAPI spec with `@hey-api/openapi-ts`.

The package is ESM only and needs Node 20 or later.

## Install

The package is published to the Palisade organisation's GitHub Packages
registry. Create a token with the `read:packages` scope and point the
`@palisadeinc` scope at the registry in your project's `.npmrc`:

```ini
@palisadeinc:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${NPM_TOKEN}
```

```sh
npm install @palisadeinc/typescript-sdk
```

## Use

The SDK has no default environment. Every call takes a client made by
`createClient`, and `baseUrl` is required, so a call without one does not
type-check.

```ts
import { createClient, vaultServiceListVaults } from '@palisadeinc/typescript-sdk';

const client = createClient({
  auth: () => `Bearer ${token}`,
  baseUrl: 'https://api.sandbox.palisade.co'
});

const { data, error } = await vaultServiceListVaults({ client });
```

`auth` is called on every request, so it can return a fresh token each time.

## Develop

```sh
nvm use          # Node 22.18 or later
npm ci
npm run build    # generate from test/fixtures/public-spec.yaml, then tsc into dist/
```

The code in `src/generated/` is never committed. `npm run generate` writes it
from the spec named by `PUBLIC_SPEC` (default `test/fixtures/public-spec.yaml`).
