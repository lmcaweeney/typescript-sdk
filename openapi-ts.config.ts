import { defineConfig } from '@hey-api/openapi-ts';

// Same plugin set as custody's frontend/customer-ui/openapi-ts.config.ts, minus its
// client plugin and runtimeConfigPath: the SDK has no default client, so every call
// needs a client from createClient({ baseUrl }) and a missing base URL fails to compile.
// Output is gitignored: it is a build artefact regenerated from the spec on every build.
export default defineConfig({
  input: process.env.PUBLIC_SPEC ?? 'test/fixtures/public-spec.yaml',
  output: { importFileExtension: '.js', path: 'src/generated' },
  plugins: [
    '@hey-api/client-fetch',
    { client: false, name: '@hey-api/sdk' },
    '@hey-api/schemas',
    {
      // 'javascript' emits a const object, so enums can be enumerated at runtime.
      enums: 'javascript',
      name: '@hey-api/typescript'
    }
  ]
});
