// Vitest stub for the `server-only` package. The real package throws when
// imported outside a React Server Component bundle, which breaks unit tests
// that import server modules directly. Source keeps `import 'server-only'`.
export {};
