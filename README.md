# typeorm-dynamodb

This package adds DynamoDB support to TypeORM.  It works by wrapping TypeORM.
Supports Typeorm version 0.3+

To get started using NPM, you can use the following commands:

```
npm install --save typeorm-dynamodb
```

## Initializing the datasource
In dynamodb we don't really "open" a connection.  However, we will need to read in all the entities so TypeORM knows about them.

There are two easy ways to initialized TypeORM.

### datasourceManager.open
```typescript
import { datasourceManager } from 'typeorm-dynamodb'
import { User } from '../entities/user.ts'

const run = async () => {
    await datasourceManager.open({
        entities: [User],
        synchronize: false // true will attempt to create tables
    })
    // now you can read / write to dynamodb
}

```

### datasourceInitializer ExpressJS middleware

```typescript
import express from 'express'
import { datasourceInitializer, environmentUtils, pageableRoutes } from 'typeorm-dynamodb'
import { User } from '../entities/user'

const app = express()
app.use(datasourceInitializer({
    entities: [User],
    synchronize: environmentUtils.isLocal()
}))
app.use(pageableRoutes)
// ... continue with Express configuration

```
#### In the above example I am creating the database tables if NODE_ENV=local
#### Also see how I am passing in the entities.  I've found this helps reduce the lambda cold start.

### pageableRoutes ExpressJS middleware

This will automatically parse query string parameters "page", "size" and "sort" and populate a req.pageable object.
You can pass pageable straight through to your findPage repository method to pull back a limited result set.

## Create an Entity

```typescript
import { Entity, PrimaryColumn, Column } from 'typeorm'
import { GlobalSecondaryIndex } from 'typeorm-dynamodb'

@Entity({ name: 'user' })
@GlobalSecondaryIndex({ name: 'ageIndex', partitionKey: 'age', sortKey: ['lastname','firstname'] })
export class User extends BaseEntity {
    @PrimaryColumn({ name: 'id', type: 'varchar' })
    id: string

    @Column({ name: 'firstname', type: 'varchar' })
    firstname: string

    @Column({ name: 'lastname', type: 'varchar' })
    lastname: string

    @Column({ name: 'age', type: 'varchar' })
    age: string
}

```

## Create a Repository (old Typeorm 0.2 way)

```typescript
import { EntityRepository } from 'typeorm'
import { PagingAndSortingRepository } from 'typeorm-repository'
import { User } from '../entities/user'

export class UserRepository extends PagingAndSortingRepository<User> {

}
```

## Create a Repository (new Typeorm 0.3 way)

```typescript
import { getRepository } from './datasource-manager'
import { DataSource } from 'typeorm/data-source/DataSource'

const repository = getRepository(User)
```

## CRUD Service Example

```typescript
import { User } from '../entities/user'
import { getRepository } from 'typeorm-dynamodb'

export class UserService {

    async get (id: string) {
        return getRepository(User).get(id)
    }

    async put (user: User) {
        await getRepository(User).put(user)
    }

    async delete (id: string) {
        await getRepository(User).delete({ id })
    }

    async findPage (criteria: any, pageable: Pageable) {
        const repository = getRepository(User)
        if (criteria.age) {
            return repository.findPage({
                index: 'ageIndex',
                where: {
                    age: criteria.age
                }
            }, pageable)
        }
        return repository.findPage({}, pageable)
    }
}
```

## GlobalSecondaryIndex

### Reading
In the User example the GlobalSecondaryIndex annotation allows you to use the dynamodb query method.  It's extremely important to 
use an index whenever you are querying to avoid full table scans.  

### Writing
When new records are written to the database a column will be populated automatically that will store the value needed by the index.
For example, the sort column ```["lastname","firstname"]``` will automatically populate a column "lastname#firstname" when the record is 
saved to the database.  Magic!

## DynamoDB Transactions

This package now supports DynamoDB transactions, allowing you to perform multiple operations atomically across multiple tables. All operations either succeed together or fail together, ensuring data consistency.

### Transaction callbacks

Use `DataSource.transaction()` and get repositories from the callback manager. The driver buffers writes until the callback succeeds and sends them in a single DynamoDB `TransactWriteItems` request. Throwing from the callback discards the buffered writes.

```typescript
import { DynamoEntityManager, getConnection, isConditionalCheckFailed } from 'typeorm-dynamodb'

try {
    await getConnection().transaction(async (manager: DynamoEntityManager) => {
        await manager.getRepository(UniqueEmail).putIfAbsent({ email: user.email })
        await manager.getRepository(User).put(user)
    })
} catch (error) {
    if (!isConditionalCheckFailed(error)) throw error
    // The email is already taken. Neither write was committed.
}
```

Repository and manager writes apply column `to` transformers before building composite secondary index keys. Use entity values with these methods, and persisted values in raw `batchWrite()` documents and condition expressions. If a composite index was populated from untransformed values, rewrite affected items to regenerate their index keys before querying the index with transformed values.

### Using the `@Transactional()` decorator

Opening the data source initializes [typeorm-transactional](https://github.com/Aliheym/typeorm-transactional) by default. Import `Transactional` from that package. Repositories obtained before the call use the transaction associated with the decorated method.

```typescript
import { Transactional } from 'typeorm-transactional'
import { getRepository } from 'typeorm-dynamodb'

export class UserService {
    private readonly users = getRepository(User)
    private readonly uniqueEmails = getRepository(UniqueEmail)

    @Transactional()
    async register (user: User) {
        await this.uniqueEmails.putIfAbsent({ email: user.email })
        return this.users.put(user)
    }
}
```

For manual transactions, use `getConnection().createQueryRunner()` and obtain repositories from `queryRunner.manager`. Start the transaction before writing and release the runner in `finally` after committing or rolling back.

### Conditional Inserts

Use `putIfAbsent()` to create an item only if its primary key is absent. The repository applies its usual single-item mapping, including generated columns and composite index keys, and DynamoDB checks the condition as part of the write.

```typescript
import { getRepository, isConditionalCheckFailed } from 'typeorm-dynamodb'

try {
    await getRepository(Job).putIfAbsent({ id: 'job-1', status: 'queued' })
} catch (error) {
    if (!isConditionalCheckFailed(error)) throw error
    // The item already exists.
}
```

In a transaction, handle the condition failure when committing the transaction.

### Conditional replacements, deletes, and checks

Use the same `condition` shape on `putOne()`, `deleteOne()`, and `updateExpression()`. `putOne()` replaces the whole item when the condition matches. `deleteOne()` deletes the item only when the condition matches. Without an active transaction, DynamoDB evaluates the condition as part of the single write.

Use `conditionCheck(key, condition)` on a transaction-bound repository to check a separate item without writing it. DynamoDB evaluates every condition at commit. A failed condition cancels the entire transaction. Use the condition on the write itself when checking an item you are also writing, because DynamoDB allows one action per item per transaction.

```typescript
import { DynamoEntityManager, getConnection, WriteCondition } from 'typeorm-dynamodb'

const atRevision = (revision: number): WriteCondition => ({
    expression: '#revision = :expected',
    names: { '#revision': 'revision' },
    values: { ':expected': revision },
    returnValuesOnConditionCheckFailure: 'ALL_OLD'
})

await getConnection().transaction(async (manager: DynamoEntityManager) => {
    await manager.getRepository(Workflow).conditionCheck({ id: workflowId }, atRevision(workflowRevision))
    await manager.getRepository(Job).putOne(replacementJob, { condition: atRevision(jobRevision) })
    await manager.getRepository(Lease).deleteOne({ id: leaseId }, { condition: atRevision(leaseRevision) })
})
```

Condition placeholders use persisted DynamoDB values. Repository mapping still applies to the item or key. DynamoDB errors propagate with their ordered cancellation reasons. Set `returnValuesOnConditionCheckFailure` to `ALL_OLD` when the failed condition should return the existing item.

### Conditional Updates

Add a `condition` to apply a DynamoDB `ConditionExpression` to an update. Use placeholders that differ from the update's own `#field`/`:field` names:

```typescript
import { isConditionalCheckFailed } from 'typeorm-dynamodb'

try {
    await getRepository(Job).updateExpression({
        where: { id: 'job-1' },
        setValues: { status: 'running' },
        condition: {
            expression: '#current = :queued',
            names: { '#current': 'status' },
            values: { ':queued': 'queued' }
        }
    })
} catch (error) {
    if (!isConditionalCheckFailed(error)) throw error
    // another writer changed the item first
}
```

### Initialize missing attributes

Use `ifNotExists()` in `setValues` to supply a default for an absent attribute. DynamoDB preserves existing values, including `0`, `false`, and `null`. You can combine defaults, ordinary assignments, increments, and a condition in one update.

```typescript
import { getRepository, ifNotExists } from 'typeorm-dynamodb'

await getRepository(Account).updateExpression({
    where: { id: accountId },
    setValues: {
        status: ifNotExists('active'),
        creditLimit: ifNotExists(0),
        suspended: ifNotExists(false),
        updatedAt: new Date().toISOString()
    },
    addValues: { updateCount: 1 }
})
```

Column transformers apply to the fallback value. Use this helper on individual attributes that are neither primary keys nor source columns for a derived composite index key.
An explicit `undefined` in `setValues` or `addValues` cannot remove a composite index component because the derived key would become stale.

### Remove attributes in an update

Pass `remove` with attribute names or document paths to emit a `REMOVE` clause. For example, `metadata[1].lease-owner` removes `lease-owner` from the second list item. REMOVE can run alongside assignments, increments, and a condition in one update, including at transaction commit. Primary keys and source attributes for a derived composite index key cannot be removed this way.

```typescript
await getRepository(Job).updateExpression({
    where: { id: 'job-1' },
    setValues: { status: 'dispatched' },
    addValues: { attempts: 1 },
    remove: ['leaseOwner', 'leaseUntil']
})
```

### Transaction Limitations

DynamoDB transactions have the following limitations:

- **Maximum 100 operations** per transaction
- **Cross-table support** - operations can span multiple tables
- **Reads see committed data.** Ordinary repository reads inside the callback cannot see writes buffered by that transaction.
- **PartiQL statements** must run outside a repository transaction.
- **Atomic execution** - all operations succeed or all fail

### Error Handling

```typescript
const handleTransactionErrors = async () => {
    const queryRunner = getConnection().createQueryRunner()
    
    await queryRunner.startTransaction()
    try {
        // Add operations that might exceed the 100 operation limit
        for (let i = 0; i < 150; i++) {
            await queryRunner.putOne('items', { id: `item-${i}`, data: 'test' })
        }
        
        await queryRunner.commitTransaction()
        
    } catch (error) {
        await queryRunner.rollbackTransaction()
        
        if (error.message.includes('maximum 100 operations')) {
            console.error('Too many operations in transaction')
            // Handle by splitting into multiple transactions
        } else if (error.message.includes('Transaction failed')) {
            console.error('DynamoDB transaction failed:', error)
            // Handle DynamoDB-specific errors (conditional check failures, etc.)
        }
        
        throw error
    }
}
```

### Complex Transaction Example

```typescript
const complexTransaction = async () => {
    const queryRunner = getConnection().createQueryRunner()
    
    await queryRunner.startTransaction()
    try {
        // Create user account
        await queryRunner.putOne('users', {
            id: 'user-123',
            email: 'alice@example.com',
            status: 'active',
            createdAt: new Date().toISOString()
        })
        
        // Create user profile
        await queryRunner.putOne('profiles', {
            userId: 'user-123',
            firstName: 'Alice',
            lastName: 'Johnson',
            preferences: { newsletter: true }
        })
        
        // Initialize user wallet
        await queryRunner.putOne('wallets', {
            userId: 'user-123',
            balance: 0.00,
            currency: 'USD'
        })
        
        // Create audit log entries
        const auditEntries = [
            { id: 'audit-1', action: 'USER_CREATED', userId: 'user-123', timestamp: Date.now() },
            { id: 'audit-2', action: 'PROFILE_CREATED', userId: 'user-123', timestamp: Date.now() },
            { id: 'audit-3', action: 'WALLET_CREATED', userId: 'user-123', timestamp: Date.now() }
        ]
        await queryRunner.putMany('audit_logs', auditEntries)
        
        // Clean up temporary data
        await queryRunner.deleteMany('temp_registrations', [
            { registrationId: 'temp-123' },
            { registrationId: 'temp-124' }
        ])
        
        await queryRunner.commitTransaction()
        console.log('Complex user registration transaction completed!')
        
    } catch (error) {
        await queryRunner.rollbackTransaction()
        console.error('User registration failed, all changes rolled back')
        throw error
    }
}
```

### Best Practices

1. **Keep transactions small** - Minimize the number of operations to improve performance
2. **Handle rollbacks** - Always wrap transactions in try/catch blocks
3. **Idempotent operations** - Design operations to be safely retryable
4. **Batch related changes** - Group logically related operations together
5. **Monitor limits** - Stay well under the 100 operation limit per transaction
