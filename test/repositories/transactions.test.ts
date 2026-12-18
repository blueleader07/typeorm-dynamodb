import { randomUUID } from 'node:crypto'
import { marshall } from '@aws-sdk/util-dynamodb'
import sinon from 'sinon'
import { Column, Entity, PrimaryColumn } from 'typeorm'
import { Transactional } from 'typeorm-transactional'
import {
    DynamoClient, DynamoEntityManager, GlobalSecondaryIndex, PagingAndSortingRepository,
    YesNoIndicatorTransformer, getConnection, getCustomRepository, getRepository, isConditionalCheckFailed, open
} from '../../src'

@GlobalSecondaryIndex({ name: 'tenantEnabled', partitionKey: ['tenant', 'enabled'] })
@Entity('transaction_entities')
class Account {
    @PrimaryColumn({ type: 'varchar' })
    id: string

    @Column({ type: 'varchar' })
    tenant: string

    @Column({ type: 'varchar', transformer: new YesNoIndicatorTransformer() })
    enabled: boolean
}

@Entity('transaction_uniqueness')
class UniqueAccount {
    @PrimaryColumn({ type: 'varchar' })
    id: string
}

class AccountRepository extends PagingAndSortingRepository<Account> {}

const account = { id: 'person', tenant: 'team', enabled: true }
const storedAccount = { id: 'person', tenant: 'team', enabled: 'Y', 'tenant#enabled': 'team#Y' }
const uniquePut = {
    TableName: 'transaction_uniqueness',
    Item: { id: 'unique' },
    ConditionExpression: 'attribute_not_exists(#partitionKey)',
    ExpressionAttributeNames: { '#partitionKey': 'id' }
}
const success = { $metadata: {} }
const itIntegration = process.env.FLOCI_INTEGRATION === 'true' ? it : it.skip

describe('repository transactions', () => {
    beforeAll(async () => {
        const integration = process.env.FLOCI_INTEGRATION === 'true'
        await open({
            entities: [Account, UniqueAccount],
            synchronize: integration,
            clientConfig: integration ? {
                endpoint: process.env.DYNAMO_ENDPOINT || 'http://localhost:4566',
                region: 'us-east-1',
                credentials: { accessKeyId: 'test', secretAccessKey: 'test' }
            } : undefined
        })
    })

    afterEach(() => sinon.restore())

    it('commits the conditional record and mapped entity in a single request', async () => {
        const put = sinon.stub(DynamoClient.prototype, 'put').resolves(success)
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        const query = sinon.stub(DynamoClient.prototype, 'query').resolves({ ...success, Items: [marshall(storedAccount)] })
        const input = { ...account }

        await getConnection().transaction(async (manager: DynamoEntityManager) => {
            const repository = manager.getRepository(Account)
            expect(manager.queryRunner).toBeDefined()
            expect(repository.queryRunner).toBe(manager.queryRunner)
            await manager.getRepository(UniqueAccount).putIfAbsent({ id: 'unique' })
            await repository.putOne(input)
            expect(put.called).toBe(false)
            expect(commit.called).toBe(false)
        })

        expect(commit.callCount).toBe(1)
        expect(commit.firstCall.args[0]).toEqual({ TransactItems: [
            { Put: uniquePut },
            { Put: { TableName: 'transaction_entities', Item: storedAccount } }
        ] })
        await getRepository(Account).putOne(input)
        expect(put.firstCall.args[0]).toEqual({ TableName: 'transaction_entities', Item: storedAccount })
        expect(input.enabled).toBe(true)
        await expect(getRepository(Account).findAll({ index: 'tenantEnabled', where: { tenant: 'team', enabled: true } }))
            .resolves.toEqual([{ ...storedAccount, enabled: true }])
        expect(query.firstCall.args[0].ExpressionAttributeValues).toEqual({ ':tenant_enabled': { S: 'team#Y' } })
    })

    it('uses the decorator context for a pre-existing custom repository and does not expose buffered writes to reads', async () => {
        const put = sinon.stub(DynamoClient.prototype, 'put').resolves(success)
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        sinon.stub(DynamoClient.prototype, 'query').resolves({ ...success, Items: [] })
        const repository = getCustomRepository(AccountRepository, Account)
        const error = new Error('abort decorated method')

        class AccountService {
            @Transactional()
            async createAccount (abort = false) {
                await repository.save({ ...account })
                expect(await repository.findOneBy({ id: account.id })).toBeNull()
                expect(put.called).toBe(false)
                expect(commit.called).toBe(false)
                if (abort) throw error
            }
        }

        const service = new AccountService()
        await expect(service.createAccount(true)).rejects.toBe(error)
        expect(commit.called).toBe(false)
        await service.createAccount()
        expect(commit.firstCall.args[0]).toEqual({ TransactItems: [
            { Put: { TableName: 'transaction_entities', Item: storedAccount } }
        ] })
    })

    it('discards buffered writes when the callback throws', async () => {
        const put = sinon.stub(DynamoClient.prototype, 'put').resolves(success)
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        const error = new Error('abort callback')

        await expect(getConnection().transaction(async (manager: DynamoEntityManager) => {
            await manager.getRepository(UniqueAccount).putIfAbsent({ id: 'aborted' })
            await manager.getRepository(Account).putOne({ ...account })
            throw error
        })).rejects.toBe(error)
        expect(put.called).toBe(false)
        expect(commit.called).toBe(false)

        await getConnection().transaction(async (manager: DynamoEntityManager) => {
            await manager.getRepository(UniqueAccount).putIfAbsent({ id: 'unique' })
        })
        expect(commit.firstCall.args[0]).toEqual({ TransactItems: [{ Put: uniquePut }] })
    })

    it('uses the same transformed update payload inside and outside transactions', async () => {
        const update = sinon.stub(DynamoClient.prototype, 'update').resolves(success)
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        const options = {
            where: { id: account.id },
            setValues: { tenant: 'team', enabled: false },
            condition: { expression: 'attribute_exists(#existingId)', names: { '#existingId': 'id' } }
        }
        const payload = {
            TableName: 'transaction_entities', Key: { id: account.id },
            ConditionExpression: 'attribute_exists(#existingId)',
            UpdateExpression: 'SET #tenant = :tenant, #enabled = :enabled, #tenant_enabled = :tenant_enabled',
            ExpressionAttributeNames: {
                '#tenant': 'tenant', '#enabled': 'enabled', '#tenant_enabled': 'tenant#enabled', '#existingId': 'id'
            },
            ExpressionAttributeValues: { ':tenant': 'team', ':enabled': 'N', ':tenant_enabled': 'team#N' }
        }

        await getRepository(Account).updateExpression(options)
        expect(update.firstCall.args[0]).toEqual(payload)
        await getConnection().transaction(async (manager: DynamoEntityManager) => {
            await manager.getRepository(Account).updateExpression(options)
        })
        expect(update.callCount).toBe(1)
        expect(commit.firstCall.args[0]).toEqual({ TransactItems: [{ Update: payload }] })
        expect(options.setValues.enabled).toBe(false)
    })

    it('buffers bulk writes and paginates query deletes without waiting for pending deletes', async () => {
        const batchWrite = sinon.stub(DynamoClient.prototype, 'batchWrite').resolves(success)
        const scan = sinon.stub(DynamoClient.prototype, 'scan')
        const cursor = marshall({ id: 'old-1' })
        scan.onFirstCall().resolves({ ...success, Items: [cursor], LastEvaluatedKey: cursor })
        scan.onSecondCall().resolves({ ...success, Items: [marshall({ id: 'old-2' })] })
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)

        await getConnection().transaction(async (manager: DynamoEntityManager) => {
            await manager.getRepository(Account).putMany([{ ...account }])
            const uniqueness = manager.getRepository(UniqueAccount)
            expect(await uniqueness.deleteQueryBatch({ limit: 1 })).toBe(2)
            await uniqueness.batchWrite([{ type: 'PutRequest', item: { id: 'raw' } }])
        })

        expect(batchWrite.called).toBe(false)
        expect(scan.secondCall.args[0].ExclusiveStartKey).toEqual(cursor)
        expect(commit.firstCall.args[0]).toEqual({ TransactItems: [
            { Put: { TableName: 'transaction_entities', Item: storedAccount } },
            { Delete: { TableName: 'transaction_uniqueness', Key: { id: 'old-1' } } },
            { Delete: { TableName: 'transaction_uniqueness', Key: { id: 'old-2' } } },
            { Put: { TableName: 'transaction_uniqueness', Item: { id: 'raw' } } }
        ] })
    })

    it('propagates the failed condition without sending individual writes', async () => {
        const put = sinon.stub(DynamoClient.prototype, 'put').resolves(success)
        const error = Object.assign(new Error('duplicate'), {
            name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }]
        })
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').rejects(error)

        await expect(getConnection().transaction(async (manager: DynamoEntityManager) => {
            await manager.getRepository(UniqueAccount).putIfAbsent({ id: 'unique' })
            await manager.getRepository(Account).putOne({ ...account })
        })).rejects.toBe(error)
        expect(isConditionalCheckFailed(error)).toBe(true)
        expect(commit.callCount).toBe(1)
        expect(put.called).toBe(false)
    })

    it('isolates two concurrent transactions and an ordinary write', async () => {
        const put = sinon.stub(DynamoClient.prototype, 'put').resolves(success)
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        let resumeFirst!: () => void
        const firstPaused = new Promise<void>(resolve => { resumeFirst = resolve })
        let firstBuffered!: () => void
        const firstStarted = new Promise<void>(resolve => { firstBuffered = resolve })
        const first = getConnection().transaction(async (manager: DynamoEntityManager) => {
            await manager.getRepository(UniqueAccount).putIfAbsent({ id: 'first' })
            firstBuffered()
            await firstPaused
        })

        await firstStarted
        try {
            await getConnection().transaction(async (manager: DynamoEntityManager) => {
                await manager.getRepository(UniqueAccount).putIfAbsent({ id: 'second' })
            })
            await getRepository(UniqueAccount).putOne({ id: 'outside' })
        } finally {
            resumeFirst()
            await first
        }

        expect(put.firstCall.args[0]).toEqual({ TableName: 'transaction_uniqueness', Item: { id: 'outside' } })
        expect(commit.getCalls().map(call => call.args[0])).toEqual([
            { TransactItems: [{ Put: { ...uniquePut, Item: { id: 'second' } } }] },
            { TransactItems: [{ Put: { ...uniquePut, Item: { id: 'first' } } }] }
        ])
    })

    it('keeps a callback repository bound to its own runner inside a decorated method', async () => {
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        const repository = getRepository(UniqueAccount)

        class AccountService {
            @Transactional()
            async reserve () {
                await repository.putIfAbsent({ id: 'outer' })
                await getConnection().transaction(async (manager: DynamoEntityManager) => {
                    await manager.getRepository(UniqueAccount).putIfAbsent({ id: 'inner' })
                })
            }
        }

        await new AccountService().reserve()
        expect(commit.getCalls().map(call => call.args[0])).toEqual([
            { TransactItems: [{ Put: { ...uniquePut, Item: { id: 'inner' } } }] },
            { TransactItems: [{ Put: { ...uniquePut, Item: { id: 'outer' } } }] }
        ])
    })

    itIntegration('stores neither the entity nor the new uniqueness record when a condition fails', async () => {
        const id = randomUUID()
        const uniqueRepository = getRepository(UniqueAccount)
        const accountRepository = getRepository(Account)
        await uniqueRepository.putIfAbsent({ id: `${id}-taken` })

        await expect(getConnection().transaction(async (manager: DynamoEntityManager) => {
            const uniqueness = manager.getRepository(UniqueAccount)
            await uniqueness.putIfAbsent({ id })
            await manager.getRepository(Account).putOne({ ...account, id })
            await uniqueness.putIfAbsent({ id: `${id}-taken` })
        })).rejects.toMatchObject({ name: 'TransactionCanceledException' })

        expect(await uniqueRepository.findOneBy({ id })).toBeNull()
        expect(await accountRepository.findOneBy({ id })).toBeNull()
        expect(await uniqueRepository.findOneBy({ id: `${id}-taken` })).toEqual({ id: `${id}-taken` })
    })
})
