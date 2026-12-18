import expect from 'expect'
import { DummyRepository } from './dummy-repository'
import { datasourceManager, DynamoClient, DynamoEntityManager, getRepository, ifNotExists, isConditionalCheckFailed } from '../../src'
import { Dummy } from '../entities/dummy'
import sinon from 'sinon'
import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'

const describeFloci = process.env.FLOCI_INTEGRATION === 'true' ? describe : describe.skip

const seedDummy = async (
    id: string,
    adjustmentGroupId: string,
    adjustmentStatus: string
) => {
    const repository = getRepository(Dummy)
    const entity = new Dummy()
    entity.id = id
    entity.adjustmentGroupId = adjustmentGroupId
    entity.adjustmentStatus = adjustmentStatus
    entity.lineItemNumber = 1
    entity.lineItemName = 'line-item'
    entity.error = 'none'
    entity.created = new Date().toISOString()
    await repository.put(entity)
}

describe('crud-repository', () => {
    afterEach(() => {
        sinon.restore()
    })
    it('select', async (): Promise<any> => {
        expect(1).toBe(1)
    })

    it('updateExpression', async (): Promise<any> => {
        const createTableStub = sinon.stub(DynamoClient.prototype, 'createTable').resolves()
        const updateStub = sinon.stub(DynamoClient.prototype, 'update').resolves()

        await datasourceManager.open({
            entities: [Dummy],
            synchronize: true
        })
        const repository = datasourceManager.getCustomRepository(DummyRepository, Dummy)
        await repository.updateExpression({
            where: {
                id: '111-222-333'
            },
            setValues: {
                adjustmentStatus: 'failed',
                adjustmentGroupId: '444-555-666',
                error: 'some error occurred'
            }
        })

        const expected: any = {
            TableName: 'dummy_t',
            Key: {
                id: '111-222-333'
            },
            UpdateExpression: 'SET #adjustmentStatus = :adjustmentStatus, #adjustmentGroupId = :adjustmentGroupId, #error = :error, #adjustmentGroupId_adjustmentStatus = :adjustmentGroupId_adjustmentStatus, #id_adjustmentStatus = :id_adjustmentStatus',
            ExpressionAttributeNames: {
                '#adjustmentStatus': 'adjustmentStatus',
                '#adjustmentGroupId': 'adjustmentGroupId',
                '#error': 'error',
                '#adjustmentGroupId_adjustmentStatus': 'adjustmentGroupId#adjustmentStatus',
                '#id_adjustmentStatus': 'id#adjustmentStatus'
            },
            ExpressionAttributeValues: {
                ':adjustmentStatus': 'failed',
                ':adjustmentGroupId': '444-555-666',
                ':error': 'some error occurred',
                ':adjustmentGroupId_adjustmentStatus': '444-555-666#failed',
                ':id_adjustmentStatus': '111-222-333#failed'
            }
        }

        expect(createTableStub.calledOnce).toBe(true)
        expect(updateStub.calledWith(expected)).toBe(true)
    })

    it('updateExpression 2', async () => {
        const updateStub = sinon.stub(DynamoClient.prototype, 'update').resolves()

        await datasourceManager.open({
            entities: [Dummy]
        })
        const repository = datasourceManager.getCustomRepository(DummyRepository, Dummy)
        await repository.updateExpression({
            where: {
                id: '111-222-333'
            },
            setValues: {
                adjustmentGroupId: '444-555-666',
                adjustmentStatus: 'failed'
            },
            addValues: {
                lineItemNumber: 1
            }
        })

        const expected: any = {
            TableName: 'dummy_t',
            Key: {
                id: '111-222-333'
            },
            UpdateExpression: 'SET #adjustmentGroupId = :adjustmentGroupId, #adjustmentStatus = :adjustmentStatus, #adjustmentGroupId_adjustmentStatus = :adjustmentGroupId_adjustmentStatus, #id_adjustmentStatus = :id_adjustmentStatus ADD #lineItemNumber :lineItemNumber',
            ExpressionAttributeNames: {
                '#lineItemNumber': 'lineItemNumber',
                '#adjustmentGroupId': 'adjustmentGroupId',
                '#adjustmentStatus': 'adjustmentStatus',
                '#adjustmentGroupId_adjustmentStatus': 'adjustmentGroupId#adjustmentStatus',
                '#id_adjustmentStatus': 'id#adjustmentStatus'
            },
            ExpressionAttributeValues: {
                ':lineItemNumber': 1,
                ':adjustmentGroupId': '444-555-666',
                ':adjustmentStatus': 'failed',
                ':adjustmentGroupId_adjustmentStatus': '444-555-666#failed',
                ':id_adjustmentStatus': '111-222-333#failed'
            }
        }

        expect(updateStub.calledWith(expected)).toBe(true)
    })

    it('filter', async () => {
        const putStub = sinon.stub(DynamoClient.prototype, 'put')
        putStub.resolves()
        const scanStub = sinon.stub(DynamoClient.prototype, 'scan')
        scanStub.resolves({
            Items: []
        } as any)
        await datasourceManager.open({
            entities: [Dummy]
        })
        const repository = datasourceManager.getCustomRepository(DummyRepository, Dummy)
        await repository.put({
            id: '123',
            adjustmentStatus: 'failed',
            adjustmentGroupId: '123'
        })
        const results = await repository.findAll({
            filter: "adjustmentStatus = 'failed'"
        })

        console.log('results', results)

        const expected: any = {
            TableName: 'dummy_t',
            KeyConditionExpression: undefined,
            ExpressionAttributeNames: {
                '#adjustmentStatus': 'adjustmentStatus'
            },
            ExpressionAttributeValues: {
                ':adjustmentStatus': {
                    S: 'failed'
                }
            },
            FilterExpression: '#adjustmentStatus = :adjustmentStatus',
            ProjectionExpression: undefined,
            ScanIndexForward: true
        }

        expect(scanStub.calledWith(expected)).toBe(true)
    })

    it('multiple filters OR', async () => {
        const putStub = sinon.stub(DynamoClient.prototype, 'put')
        putStub.resolves()
        const scanStub = sinon.stub(DynamoClient.prototype, 'scan')
        scanStub.resolves({
            Items: []
        } as any)
        await datasourceManager.open({
            entities: [Dummy]
        })
        const repository = datasourceManager.getCustomRepository(DummyRepository, Dummy)
        await repository.put({
            id: '123',
            adjustmentStatus: 'failed',
            adjustmentGroupId: '123'
        })
        const results = await repository.findAll({
            filter: "adjustmentStatus = 'failed' OR adjustmentGroupId = '123'"
        })

        console.log('results', results)

        const expected: any = {
            TableName: 'dummy_t',
            KeyConditionExpression: undefined,
            ExpressionAttributeNames: {
                '#adjustmentStatus': 'adjustmentStatus',
                '#adjustmentGroupId': 'adjustmentGroupId'
            },
            ExpressionAttributeValues: {
                ':adjustmentStatus': {
                    S: 'failed'
                },
                ':adjustmentGroupId': {
                    S: '123'
                }
            },
            FilterExpression: '#adjustmentStatus = :adjustmentStatus OR #adjustmentGroupId = :adjustmentGroupId',
            ProjectionExpression: undefined,
            ScanIndexForward: true
        }

        expect(scanStub.calledWith(expected)).toBe(true)
    })

    it('multiple filters AND', async () => {
        const putStub = sinon.stub(DynamoClient.prototype, 'put')
        putStub.resolves()
        const scanStub = sinon.stub(DynamoClient.prototype, 'scan')
        scanStub.resolves({
            Items: []
        } as any)
        await datasourceManager.open({
            entities: [Dummy]
        })
        const repository = datasourceManager.getCustomRepository(DummyRepository, Dummy)
        await repository.put({
            id: '123',
            adjustmentStatus: 'failed',
            adjustmentGroupId: '123'
        })
        const results = await repository.findAll({
            filter: "adjustmentStatus = 'failed' AND adjustmentGroupId = '123'"
        })

        console.log('results', results)

        const expected: any = {
            TableName: 'dummy_t',
            KeyConditionExpression: undefined,
            ExpressionAttributeNames: {
                '#adjustmentStatus': 'adjustmentStatus',
                '#adjustmentGroupId': 'adjustmentGroupId'
            },
            ExpressionAttributeValues: {
                ':adjustmentStatus': {
                    S: 'failed'
                },
                ':adjustmentGroupId': {
                    S: '123'
                }
            },
            FilterExpression: '#adjustmentStatus = :adjustmentStatus AND #adjustmentGroupId = :adjustmentGroupId',
            ProjectionExpression: undefined,
            ScanIndexForward: true
        }

        expect(scanStub.calledWith(expected)).toBe(true)
    })

    it('writes the mapped item with a condition only for putIfAbsent', async () => {
        const putStub = sinon.stub(DynamoClient.prototype, 'put').resolves()
        await datasourceManager.open({ entities: [Dummy] })
        const repository = getRepository(Dummy)
        const item = { id: 'one', adjustmentGroupId: 'group', adjustmentStatus: 'pending' }
        const params = {
            TableName: 'dummy_t',
            Item: {
                ...item,
                'adjustmentGroupId#adjustmentStatus': 'group#pending',
                'id#adjustmentStatus': 'one#pending'
            }
        }

        await repository.putIfAbsent({ ...item })
        expect(putStub.firstCall.args[0]).toEqual({
            ...params,
            ConditionExpression: 'attribute_not_exists(#partitionKey)',
            ExpressionAttributeNames: { '#partitionKey': 'id' }
        })

        await repository.putOne({ ...item })
        expect(putStub.secondCall.args[0]).toEqual(params)
    })

    it('rejects ifNotExists on a primary key or a component of a derived index key', async () => {
        const update = sinon.stub(DynamoClient.prototype, 'update').resolves()
        await datasourceManager.open({ entities: [Dummy] })
        const repository = getRepository(Dummy)

        await expect(repository.updateExpression({ where: { id: 'one' }, setValues: { id: ifNotExists('one') } }))
            .rejects.toThrow("ifNotExists cannot update primary key 'id'")
        await expect(repository.updateExpression({ where: { id: 'one' }, setValues: { adjustmentStatus: ifNotExists('new') } }))
            .rejects.toThrow("ifNotExists cannot update composite index component 'adjustmentStatus'")
        expect(update.called).toBe(false)
    })

    it.each(['adjustmentStatus', 'lineItemName'])('rejects removing composite index component %s', async field => {
        const update = sinon.stub(DynamoClient.prototype, 'update').resolves()
        await datasourceManager.open({ entities: [Dummy] })

        await expect(getRepository(Dummy).updateExpression({
            where: { id: 'one' }, setValues: { [field]: undefined }
        })).rejects.toThrow(`Cannot remove composite index component '${field}'`)
        expect(update.called).toBe(false)
    })

    it.each([
        { field: 'adjustmentStatus', setValues: undefined },
        { field: 'lineItemName', setValues: { error: 'updated' } }
    ])('rejects removing composite index component $field through addValues', async ({ field, setValues }) => {
        const update = sinon.stub(DynamoClient.prototype, 'update').resolves()
        await datasourceManager.open({ entities: [Dummy] })

        await expect(getRepository(Dummy).updateExpression({
            where: { id: 'one' }, setValues, addValues: { [field]: undefined }
        })).rejects.toThrow(`Cannot remove composite index component '${field}'`)
        expect(update.called).toBe(false)
    })

    it('still removes an unindexed attribute through addValues while incrementing another', async () => {
        const update = sinon.stub(DynamoClient.prototype, 'update').resolves()
        await datasourceManager.open({ entities: [Dummy] })

        await getRepository(Dummy).updateExpression({ where: { id: 'one' }, addValues: { error: undefined, attempts: 1 } })

        expect(update.firstCall.args[0]).toEqual({
            TableName: 'dummy_t', Key: { id: 'one' },
            UpdateExpression: 'REMOVE #error ADD #attempts :attempts',
            ExpressionAttributeNames: { '#error': 'error', '#attempts': 'attempts' },
            ExpressionAttributeValues: { ':attempts': 1 }
        })
    })
})

describeFloci('crud-repository floci integration', () => {
    beforeAll(async () => {
        process.env.DYNAMO_ENDPOINT = process.env.DYNAMO_ENDPOINT || 'http://localhost:4566'
        process.env.DYNAMO_REGION = process.env.DYNAMO_REGION || 'us-east-1'
        process.env.AWS_REGION = process.env.AWS_REGION || 'us-east-1'
        process.env.AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID || 'test'
        process.env.AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY || 'test'

        const connection = await datasourceManager.open({
            entities: [Dummy],
            clientConfig: {
                endpoint: process.env.DYNAMO_ENDPOINT,
                region: process.env.AWS_REGION,
                credentials: {
                    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
                    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
                }
            }
        })
        await connection.synchronize()
    })

    it('executes real query path for findOne', async () => {
        const id = `floci-query-${Date.now()}`
        await seedDummy(id, 'floci-group-query', 'floci-status-query')

        const repository = getRepository(Dummy)
        const item = await repository.findOne(id)

        expect(item).toBeDefined()
        expect(item?.id).toBe(id)
    })

    it('initializes missing attributes and preserves existing values while SET and ADD still run', async () => {
        const id = randomUUID()
        await seedDummy(id, 'initialization-group', 'pending')
        const repository = getRepository(Dummy)
        const condition = { expression: 'attribute_exists(#pk)', names: { '#pk': 'id' } }

        await repository.updateExpression({
            where: { id }, condition,
            setValues: { 'display-name': ifNotExists('original'), retries: ifNotExists(0), ready: ifNotExists(false), updatedAt: 'first' },
            addValues: { attempts: 1 }
        })
        await repository.manager.connection.transaction(async manager => {
            await (manager as DynamoEntityManager).getRepository(Dummy).updateExpression({
                where: { id }, condition,
                setValues: { 'display-name': ifNotExists('replacement'), retries: ifNotExists(9), ready: ifNotExists(true), updatedAt: 'second' },
                addValues: { attempts: 1 }
            })
        })

        expect(await repository.findOne(id)).toMatchObject({
            'display-name': 'original', retries: 0, ready: false, updatedAt: 'second', attempts: 2
        })
    })

    it('preserves the first insert and finds it through a composite index', async () => {
        const repository = getRepository(Dummy)
        const id = randomUUID()
        const where = { adjustmentGroupId: id, adjustmentStatus: 'pending' }
        const original = { id, ...where, lineItemNumber: 1, lineItemName: 'first' }
        await repository.putIfAbsent({ ...original })

        await expect(repository.putIfAbsent({ ...original, lineItemName: 'duplicate' }))
            .rejects.toMatchObject({ name: 'ConditionalCheckFailedException' })
        expect(await repository.findOne(id)).toMatchObject(original)

        const options = { index: 'adjustmentGroupIdStatusIndex2', where }
        let items = await repository.findAll(options)
        for (let attempt = 0; items.length === 0 && attempt < 20; attempt++) {
            await setTimeout(100)
            items = await repository.findAll(options)
        }
        expect(items).toMatchObject([original])
    })

    it('allows exactly one concurrent insert for the same primary key', async () => {
        const repository = getRepository(Dummy)
        const id = randomUUID()
        const item = { id, adjustmentGroupId: id, adjustmentStatus: 'pending' }
        const results = await Promise.allSettled([
            repository.putIfAbsent({ ...item, lineItemName: 'first' }),
            repository.putIfAbsent({ ...item, lineItemName: 'second' })
        ])

        const winners = results.filter(result => result.status === 'fulfilled')
        const duplicates = results.filter(result => result.status === 'rejected')
        expect(winners).toHaveLength(1)
        expect(duplicates).toHaveLength(1)
        expect(isConditionalCheckFailed(duplicates[0].reason)).toBe(true)
        expect(await repository.findOne(id)).toMatchObject(winners[0].value)
    })

    it('checks a conditional insert when its transaction commits', async () => {
        const repository = getRepository(Dummy)
        const id = randomUUID()
        const item = { id, adjustmentGroupId: id, adjustmentStatus: 'pending' }
        await repository.putOne({ ...item, lineItemName: 'original' })

        const runner = repository.manager.connection.createQueryRunner()
        await runner.startTransaction()
        try {
            const transactional = (runner.manager as DynamoEntityManager).getRepository(Dummy)
            await transactional.putIfAbsent({ ...item, lineItemName: 'duplicate' })
            const [commit] = await Promise.allSettled([runner.commitTransaction()])
            expect(commit.status === 'rejected' && isConditionalCheckFailed(commit.reason)).toBe(true)
        } finally {
            if (runner.isTransactionActive) await runner.rollbackTransaction()
            await runner.release()
        }
        expect(await repository.findOne(id)).toMatchObject({ lineItemName: 'original' })
    })

    it('returns both rows for same-field OR filter (bug repro against real DynamoDB)', async () => {
        const groupId = `floci-group-${Date.now()}`
        const statusA = `floci-status-a-${Date.now()}`
        const statusB = `floci-status-b-${Date.now()}`

        await seedDummy(`${groupId}-1`, groupId, statusA)
        await seedDummy(`${groupId}-2`, groupId, statusB)

        const repository = getRepository(Dummy)
        const items = await repository.findAll({
            filter: `adjustmentStatus = '${statusA}' or adjustmentStatus = '${statusB}'`
        })

        const statuses = items.map((item: any) => item.adjustmentStatus)
        expect(statuses).toContain(statusA)
        expect(statuses).toContain(statusB)
    })
})
