# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `putOne()` and `deleteOne()` accept custom write conditions in standalone and transactional writes. `conditionCheck()` queues a check-only item in a repository transaction.
- `updateExpression()` accepts an explicit `remove` list alongside `SET`, `ADD`, and write conditions.

## [4.0.2]

### Added

- `ifNotExists()` initializes missing attributes through `updateExpression().setValues` and can be combined with ordinary `SET`, `ADD`, and write conditions. [Issue #94](https://github.com/blueleader07/typeorm-dynamodb/issues/94)

### Fixed

- Repository writes now use the transaction's query runner in `DataSource.transaction()` and `@Transactional()`. Conditional writes can commit atomically with related writes, and transactions use the same column transformers and composite index mapping as ordinary writes. [PR #131](https://github.com/blueleader07/typeorm-dynamodb/pull/131)

- Buffered writes keep the values supplied when queued, and explicitly bound repositories use the supplied query runner. Query-based batch deletes retry unprocessed requests before advancing.
- `YesNoIndicatorTransformer` accepts booleans and preserves already-encoded `Y` and `N` values on writes.
- Repository updates reject removals of composite index components through either `setValues` or `addValues`, avoiding stale index entries.

## [4.0.1] - 2026-12-16

### Added

- `repository.putIfAbsent()` atomically creates an item only if its primary key is absent. It uses the usual repository mapping, including composite index keys. Use `isConditionalCheckFailed()` to identify a duplicate. [PR #127](https://github.com/blueleader07/typeorm-dynamodb/pull/127)

### Fixed

- Entity reads now apply column transformers, including queries, scans, batch reads, and streams. `YesNoIndicatorTransformer` also accepts native booleans stored by earlier versions. [PR #128](https://github.com/blueleader07/typeorm-dynamodb/pull/128)

### Security

- Updated `minimatch` to 11.0.13 to address three security advisories. [GHSA-cf2h-pxjq-68xw](https://github.com/advisories/GHSA-cf2h-pxjq-68xw), [GHSA-hqmv-qgp3-jx75](https://github.com/advisories/GHSA-hqmv-qgp3-jx75), [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4)

## [4.0.0] - 2026-11-06

### Added

- `UpdateExpressionOptions.condition` adds a DynamoDB `ConditionExpression` (with its own attribute names and values) to `repository.updateExpression()` and `manager.update()`, including inside transactions. Placeholders that collide with the update's own placeholders throw.
- `isConditionalCheckFailed(error)` recognises failed conditions from single writes (`ConditionalCheckFailedException`) and transactions (`TransactionCanceledException` with a `ConditionalCheckFailed` reason).

### Changed

- Minimum supported Node.js version is now 20 (Node 18 is end-of-life; CI already tests 20, 22 and 24).

### Fixed

- `findAll({ limit })` now continues across DynamoDB pages until the requested number of items has been collected instead of treating `limit` as only the first request size.
- Added a unit test covering multi-page `findAll({ limit })` behavior to verify the method stops paging once the requested item count is reached.
- Fixed filter placeholder collisions in `FindOptions` when the same field appears multiple times in a `filter` expression (for example `field = 'a' OR field = 'b'`), by generating unique expression attribute value aliases per occurrence.
- Updated filter parsing for `contains(...)` and standard comparison filters so `toFilterExpression()` and `toExpressionAttributeValues()` stay aligned on the same generated placeholder names.
- Added regression tests for duplicate-field filter aliases and kept real DynamoDB integration validation in `crud-repository` tests behind the `FLOCI_INTEGRATION=true` flag.
- Fixed `FindOptions` parsing for parenthesized filter groups (for example `(formId = 'a' OR formId = 'b') AND status = 'OPEN'`) so generated regex patterns no longer fail and expression attribute values remain valid.
- Escaped dynamic field-name regex input in filter conversion to prevent malformed-pattern runtime errors when special characters appear in parsed tokens.
- Added regression tests for parenthesized OR groups combined with AND, including multiple parenthesized groups in one filter expression.

### Changed

- **Upgraded CI to Node 24**: Updated publish workflow to use Node 24 (which bundles npm 11.5.1+), required for npm Trusted Publishing (OIDC). CI matrix updated from `[18.x, 20.x, 22.x]` to `[20.x, 22.x, 24.x]`.
- **Removed manual npm upgrade step**: The `npm install -g npm@latest` step in the publish workflow was causing `MODULE_NOT_FOUND` errors on Node 22 runners; it is no longer needed with Node 24.
- **Simplified publish command**: Removed `--provenance` flag from `npm publish` — provenance attestations are now generated automatically by npm Trusted Publishing.

## [3.1.0] - 2025-12-28

### Changed

- **Upgraded to ESLint 9**: Migrated from ESLint 7 to ESLint 9.39.2 with modern flat config format (`eslint.config.mjs`)
- **Upgraded TypeScript ESLint**: Updated `@typescript-eslint/parser` and `@typescript-eslint/eslint-plugin` from 4.4.0 to 8.50.1
- **Removed eslint-config-standard**: Removed old `eslint-config-standard` and related plugins (incompatible with ESLint 9), now using `@eslint/js` and `typescript-eslint` directly

- **`deleteAll` now returns `DeleteResult`**: Updated to match TypeORM 0.3.28+ interface requirements. Returns a `DeleteResult` with the count of deleted rows instead of `void`.
  
  ```typescript
  // All existing code continues to work
  const result = await manager.deleteAll(User);
  console.log(`Deleted ${result.affected} rows`);
  
  const result2 = await manager.deleteAll(User, options, customKeyMapper);
  console.log(`Deleted ${result2.affected} filtered rows`);
  ```

- **`deleteAllBy` now returns `DeleteResult`**: Returns a `DeleteResult` with the count of deleted rows for consistency with TypeORM patterns.

- **`deleteQueryBatch` now returns deletion count**: Returns `Promise<number>` with the count of deleted items to support tracking in calling methods.

### Fixed

- Fixed TypeScript compilation errors with TypeORM 0.3.28+
- Fixed return type incompatibilities: changed `undefined` to `null` in `findOne` and `findOneBy` methods to match TypeORM's type signatures
- Added `sql()` method to `DynamoQueryRunner` to satisfy TypeORM's `QueryRunner` interface (throws `TypeORMError` as SQL is not supported by DynamoDB)

### Added

- `DynamoEntityManager.getRepository()` now returns `PagingAndSortingRepository<Entity>` which extends TypeORM's `Repository<Entity>` with additional DynamoDB-specific pagination and sorting capabilities
- `KeyMapper` type export for type-safe key mapping functions: `export type KeyMapper = (entity: ObjectLiteral) => ObjectLiteral`

## [3.0.54] - Previous Release

- See git history for changes prior to changelog adoption

