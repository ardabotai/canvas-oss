import { defineConfig } from 'vitest/config';
export default defineConfig({test:{include:['src/**/*.test.ts'],coverage:{provider:'v8',include:['src/bridge.ts','src/state.ts','src/artifactValidation.ts'],reporter:['text','json-summary']}}});
