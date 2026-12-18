import { randomUUID } from 'node:crypto'
import { NumberValue } from '@aws-sdk/lib-dynamodb'
import { marshall } from '@aws-sdk/util-dynamodb'
import sinon from 'sinon'
import { Column, Entity, PrimaryColumn } from 'typeorm'
import { Transactional } from 'typeorm-transactional'
import {
    DynamoClient, DynamoEntityManager, GlobalSecondaryIndex, PagingAndSortingRepository,
    WriteCondition, YesNoIndicatorTransformer, getConnection, getCustomRepository, getRepository, isConditionalCheckFailed, open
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
const atRevision = (revision: number): WriteCondition => ({
    expression: '#revision = :expected', names: { '#revision': 'revision' }, values: { ':expected': revision },
    returnValuesOnConditionCheckFailure: 'ALL_OLD'
})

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

    it('submits check-only, conditional replacement, conditional delete, and REMOVE operations in order', async () => {
        const put = sinon.stub(DynamoClient.prototype, 'put').resolves(success)
        const remove = sinon.stub(DynamoClient.prototype, 'delete').resolves(success)
        const update = sinon.stub(DynamoClient.prototype, 'update').resolves(success)
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        const condition = atRevision(1)
        const params = {
            ConditionExpression: '#revision = :expected', ExpressionAttributeNames: { '#revision': 'revision' },
            ExpressionAttributeValues: { ':expected': 1 }, ReturnValuesOnConditionCheckFailure: 'ALL_OLD'
        }

        await getConnection().transaction(async (manager: DynamoEntityManager) => {
            const uniqueness = manager.getRepository(UniqueAccount)
            await uniqueness.conditionCheck({ id: 'guard' }, condition)
            await manager.getRepository(Account).putOne({ ...account }, { condition })
            await uniqueness.deleteOne({ id: 'old' }, { condition })
            await uniqueness.updateExpression({
                where: { id: 'lease' }, setValues: { state: 'dispatched', 'metadata[1].lease-owner': 'updated literal' },
                addValues: { attempts: 1 },
                remove: ['lease', 'metadata[1].lease-owner'], condition
            })
            condition.values![':expected'] = 99
            expect(put.called || remove.called || update.called || commit.called).toBe(false)
        })

        expect(commit.callCount).toBe(1)
        expect(commit.firstCall.args[0]).toEqual({ TransactItems: [
            { ConditionCheck: { TableName: 'transaction_uniqueness', Key: { id: 'guard' }, ...params } },
            { Put: { TableName: 'transaction_entities', Item: storedAccount, ...params } },
            { Delete: { TableName: 'transaction_uniqueness', Key: { id: 'old' }, ...params } },
            { Update: {
                TableName: 'transaction_uniqueness', Key: { id: 'lease' }, ...params,
                UpdateExpression: 'SET #state = :state, #metadata_1__lease_owner = :metadata_1__lease_owner REMOVE #lease, #metadata[1].#lease_owner ADD #attempts :attempts',
                ExpressionAttributeNames: {
                    '#state': 'state', '#attempts': 'attempts', '#lease': 'lease', '#metadata': 'metadata',
                    '#lease_owner': 'lease-owner', '#revision': 'revision', '#metadata_1__lease_owner': 'metadata[1].lease-owner'
                },
                ExpressionAttributeValues: { ':state': 'dispatched', ':attempts': 1, ':expected': 1, ':metadata_1__lease_owner': 'updated literal' }
            } }
        ] })
    })

    it('sends conditional single-item puts and deletes immediately outside transactions', async () => {
        const put = sinon.stub(DynamoClient.prototype, 'put').resolves(success)
        const remove = sinon.stub(DynamoClient.prototype, 'delete').resolves(success)
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        const options = { condition: { expression: 'attribute_exists(#pk)', names: { '#pk': 'id' } } }
        const params = { ConditionExpression: 'attribute_exists(#pk)', ExpressionAttributeNames: { '#pk': 'id' } }
        const repository = getRepository(UniqueAccount)

        await repository.putOne({ id: 'one' }, options)
        await repository.deleteOne({ id: 'one' }, options)
        await expect(repository.conditionCheck({ id: 'one' }, options.condition)).rejects.toThrow('requires an active repository transaction')
        expect(put.firstCall.args[0]).toEqual({ TableName: 'transaction_uniqueness', Item: { id: 'one' }, ...params })
        expect(remove.firstCall.args[0]).toEqual({ TableName: 'transaction_uniqueness', Key: { id: 'one' }, ...params })
        expect(commit.called).toBe(false)
    })

    it('validates explicit REMOVE paths and supports remove-only updates', async () => {
        const update = sinon.stub(DynamoClient.prototype, 'update').resolves(success)

        await expect(getRepository(Account).updateExpression({ where: { id: 'one' }, remove: ['enabled'] }))
            .rejects.toThrow("Cannot remove composite index component 'enabled'")
        await expect(getRepository(UniqueAccount).updateExpression({ where: { id: 'one' }, remove: ['id'] }))
            .rejects.toThrow("Cannot remove primary key 'id'")
        await expect(getRepository(UniqueAccount).updateExpression({ where: { id: 'one' }, remove: ['metadata[bad].owner'] }))
            .rejects.toThrow('Invalid REMOVE attribute path')
        await expect(getRepository(UniqueAccount).updateExpression({ where: { id: 'one' }, setValues: { lease: 1 }, remove: ['lease'] }))
            .rejects.toThrow("Attribute 'lease' appears in more than one update action")
        await expect(getRepository(UniqueAccount).updateExpression({
            where: { id: 'one' }, setValues: { 'metadata[1].owner': undefined }, remove: ['metadata[01].owner']
        })).rejects.toThrow("Attribute 'metadata[01].owner' appears in more than one update action")
        expect(update.called).toBe(false)

        await getRepository(UniqueAccount).updateExpression({ where: { id: 'one' }, remove: ['lease'] })
        expect(update.firstCall.args[0]).toEqual({
            TableName: 'transaction_uniqueness', Key: { id: 'one' },
            UpdateExpression: 'REMOVE #lease', ExpressionAttributeNames: { '#lease': 'lease' }
        })

        await getRepository(UniqueAccount).updateExpression({ where: { id: 'one' }, remove: ['metadata.lease-owner'] })
        expect(update.secondCall.args[0]).toEqual({
            TableName: 'transaction_uniqueness', Key: { id: 'one' },
            UpdateExpression: 'REMOVE #metadata.#lease_owner',
            ExpressionAttributeNames: { '#metadata': 'metadata', '#lease_owner': 'lease-owner' }
        })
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

    it.each([
        [true, 'Y'], ['Y', 'Y'], [false, 'N'], ['N', 'N']
    ])('stores indicator %p as %s in ordinary and transactional writes', async (indicator, stored) => {
        const put = sinon.stub(DynamoClient.prototype, 'put').resolves(success)
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        // Older callers may already encode indicator values before handing them to a repository.
        const item = { ...account, enabled: indicator as unknown as Account['enabled'] }
        const payload = {
            TableName: 'transaction_entities',
            Item: { ...account, enabled: stored, 'tenant#enabled': `team#${stored}` }
        }

        await getRepository(Account).putOne({ ...item })
        await getConnection().transaction(async (manager: DynamoEntityManager) => {
            await manager.getRepository(Account).putOne({ ...item })
        })

        expect(put.firstCall.args[0]).toEqual(payload)
        expect(commit.firstCall.args[0]).toEqual({ TransactItems: [{ Put: payload }] })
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

    it('uses an explicitly supplied runner even when the constructor receives the default manager', async () => {
        const put = sinon.stub(DynamoClient.prototype, 'put').resolves(success)
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        const connection = getConnection()
        const runner = connection.createQueryRunner()
        const repository = new AccountRepository(Account, connection.manager, runner)

        await runner.startTransaction()
        try {
            await repository.putOne({ ...account })
            expect(put.called).toBe(false)
            await runner.rollbackTransaction()
        } finally {
            await runner.release()
        }
        expect(commit.called).toBe(false)
    })

    it('snapshots mapped put and update values before the caller can change their contents', async () => {
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        const profile = {
            labels: ['original'],
            binary: Buffer.from([1, 2]),
            map: new Map([['color', { value: 'blue' }]]),
            price: NumberValue.from('9007199254740993'),
            scores: new Set([1, 2])
        }
        const patch = { notes: ['first'] }
        await getConnection().transaction(async (manager: DynamoEntityManager) => {
            await manager.getRepository(Account).putOne({ ...account, profile } as Account)
            await manager.getRepository(UniqueAccount).updateExpression({
                where: { id: 'update' }, setValues: { patch }
            })
            profile.labels[0] = 'modified'
            profile.binary[0] = 9
            profile.map.get('color')!.value = 'red'
            Object.assign(profile.price, { value: '0' })
            profile.scores.add(99)
            patch.notes.push('later')
        })

        const items = commit.firstCall.args[0].TransactItems
        const committedProfile = items?.[0].Put?.Item?.profile
        expect(committedProfile).toEqual({
            labels: ['original'], binary: Buffer.from([1, 2]),
            map: new Map([['color', { value: 'blue' }]]),
            price: NumberValue.from('9007199254740993'), scores: new Set([1, 2])
        })
        expect(marshall({ profile: committedProfile }).profile.M?.price).toEqual({ N: '9007199254740993' })
        expect(items?.[1].Update?.ExpressionAttributeValues?.[':patch']).toEqual({ notes: ['first'] })
    })

    it('snapshots raw batch puts and delete keys before commit', async () => {
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        const item = { id: 'new', nested: { value: 'original' } }
        const key = { id: 'old' }

        await getConnection().transaction(async (manager: DynamoEntityManager) => {
            await manager.getRepository(UniqueAccount).batchWrite([
                { type: 'PutRequest', item }, { type: 'DeleteRequest', item: key }
            ])
            item.id = 'different-put'
            item.nested.value = 'changed'
            key.id = 'different-delete'
        })

        expect(commit.firstCall.args[0]).toEqual({ TransactItems: [
            { Put: { TableName: 'transaction_uniqueness', Item: { id: 'new', nested: { value: 'original' } } } },
            { Delete: { TableName: 'transaction_uniqueness', Key: { id: 'old' } } }
        ] })
    })

    it('snapshots ArrayBuffer and the exact byte ranges of offset views', async () => {
        const commit = sinon.stub(DynamoClient.prototype, 'transactWrite').resolves(success)
        const bytes = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80])
        const buffer = bytes.buffer
        const typed = new Uint16Array(buffer, 2, 2)
        const view = new DataView(buffer, 1, 3)

        await getConnection().transaction(async (manager: DynamoEntityManager) => {
            await manager.getRepository(UniqueAccount).batchWrite([
                { type: 'PutRequest', item: { id: 'binary', buffer, typed, view } }
            ])
            bytes.fill(255)
        })

        const item = commit.firstCall.args[0].TransactItems?.[0].Put?.Item
        expect(item?.buffer).toBeInstanceOf(ArrayBuffer)
        expect(item?.typed).toBeInstanceOf(Uint16Array)
        expect(item?.view).toBeInstanceOf(DataView)
        expect([...new Uint8Array(item?.buffer)]).toEqual([10, 20, 30, 40, 50, 60, 70, 80])
        const viewBytes = (value: ArrayBufferView) => [...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)]
        expect(viewBytes(item?.typed)).toEqual([30, 40, 50, 60])
        expect(viewBytes(item?.view)).toEqual([20, 30, 40])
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

    it('retries only unprocessed deletes before advancing to the next query page', async () => {
        const table = 'transaction_uniqueness'
        const scan = sinon.stub(DynamoClient.prototype, 'scan')
        const cursor = marshall({ id: 'two' })
        scan.onFirstCall().resolves({ ...success, Items: [marshall({ id: 'one' }), cursor], LastEvaluatedKey: cursor })
        scan.onSecondCall().resolves({ ...success, Items: [marshall({ id: 'three' })] })
        const request = (id: string) => ({ DeleteRequest: { Key: { id } } })
        const batch = sinon.stub(DynamoClient.prototype, 'batchWrite').resolves(success)
        batch.onFirstCall().resolves({ ...success, UnprocessedItems: { [table]: [request('two')] } })

        await expect(getRepository(UniqueAccount).deleteQueryBatch({ limit: 2 })).resolves.toBe(3)
        expect(batch.getCalls().map(call => call.args[0])).toEqual([
            { RequestItems: { [table]: [request('one'), request('two')] } },
            { RequestItems: { [table]: [request('two')] } },
            { RequestItems: { [table]: [request('three')] } }
        ])
        expect(batch.secondCall.calledBefore(scan.secondCall)).toBe(true)
    })

    it('fails without advancing the query cursor if batch deletes remain unprocessed', async () => {
        const key = marshall({ id: 'unprocessed' })
        const scan = sinon.stub(DynamoClient.prototype, 'scan').resolves({
            ...success, Items: [key], LastEvaluatedKey: key
        })
        const batch = sinon.stub(DynamoClient.prototype, 'batchWrite').resolves({
            ...success, UnprocessedItems: { transaction_uniqueness: [{ DeleteRequest: { Key: { id: 'unprocessed' } } }] }
        })

        await expect(getRepository(UniqueAccount).deleteQueryBatch({ limit: 1 }))
            .rejects.toThrow("Could not complete all batch deletes for 'transaction_uniqueness' after 5 retries (1 unprocessed).")
        expect(batch.callCount).toBe(6)
        expect(scan.callCount).toBe(1)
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

    itIntegration('rolls back failed check, put, and delete conditions and commits when they all match', async () => {
        const prefix = randomUUID()
        const guard = { id: `${prefix}-guard`, revision: 1 }
        const old = { id: `${prefix}-put`, revision: 1, obsolete: true }
        const removed = { id: `${prefix}-delete`, revision: 1 }
        const lease = {
            id: `${prefix}-update`, revision: 1, lease: 'token', attempts: 0,
            metadata: [{ 'lease-owner': 'worker' }, { 'lease-owner': 'old', keep: true }],
            'metadata[1].lease-owner': 'literal'
        }
        const repository = getRepository(UniqueAccount)
        await repository.putMany([guard, old, removed, lease])

        const apply = (failedIndex?: number) => getConnection().transaction(async (manager: DynamoEntityManager) => {
            const scope = manager.getRepository(UniqueAccount)
            const revision = (index: number) => atRevision(index === failedIndex ? 99 : 1)
            await scope.conditionCheck({ id: guard.id }, revision(0))
            const replacement = { id: old.id, revision: 2 }
            await scope.putOne(replacement, { condition: revision(1) })
            await scope.deleteOne({ id: removed.id }, { condition: revision(2) })
            await scope.updateExpression({
                where: { id: lease.id }, setValues: { state: 'dispatched', 'metadata[1].lease-owner': 'updated literal' },
                addValues: { attempts: 1 },
                remove: ['lease', 'metadata[1].lease-owner']
            })
        })

        for (const failedIndex of [0, 1, 2]) {
            await expect(apply(failedIndex)).rejects.toMatchObject({
                name: 'TransactionCanceledException',
                CancellationReasons: [0, 1, 2, 3].map(index => expect.objectContaining({
                    Code: index === failedIndex ? 'ConditionalCheckFailed' : 'None'
                }))
            })
            expect(await repository.findOneBy({ id: old.id })).toEqual(old)
            expect(await repository.findOneBy({ id: removed.id })).toEqual(removed)
            expect(await repository.findOneBy({ id: lease.id })).toEqual(lease)
        }

        await apply()
        expect(await repository.findOneBy({ id: guard.id })).toEqual(guard)
        expect(await repository.findOneBy({ id: old.id })).toEqual({ id: old.id, revision: 2 })
        expect(await repository.findOneBy({ id: removed.id })).toBeNull()
        expect(await repository.findOneBy({ id: lease.id })).toEqual({
            id: lease.id, revision: 1, attempts: 1, state: 'dispatched',
            metadata: [{ 'lease-owner': 'worker' }, { keep: true }], 'metadata[1].lease-owner': 'updated literal'
        })
    })
})
