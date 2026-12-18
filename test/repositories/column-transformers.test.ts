import { marshall } from '@aws-sdk/util-dynamodb'
import sinon from 'sinon'
import { Column, Entity, PrimaryColumn } from 'typeorm'
import { DynamoClient, getRepository, ifNotExists, open, YesNoIndicatorTransformer } from '../../src'

@Entity('transformer_items')
class TransformerItem {
    @PrimaryColumn({ type: 'varchar' })
    id: string

    @Column({ type: 'varchar', transformer: new YesNoIndicatorTransformer() })
    enabled: boolean
}

describe('repository column transformers', () => {
    beforeAll(async () => {
        await open({ entities: [TransformerItem] })
    })

    afterEach(() => {
        sinon.restore()
    })

    it('applies the column transformer to the fallback without changing the expression', async () => {
        const update = sinon.stub(DynamoClient.prototype, 'update').resolves({ $metadata: {} })
        const enabled = ifNotExists(false)
        await getRepository(TransformerItem).updateExpression({ where: { id: 'one' }, setValues: { enabled } })

        expect(update.firstCall.args[0]).toEqual({
            TableName: 'transformer_items',
            Key: { id: 'one' },
            UpdateExpression: 'SET #enabled = if_not_exists(#enabled, :enabled)',
            ExpressionAttributeNames: { '#enabled': 'enabled' },
            ExpressionAttributeValues: { ':enabled': 'N' }
        })
        expect(enabled.fallback).toBe(false)
    })

    it('hydrates single entity reads and preserves missing items', async () => {
        const query = sinon.stub(DynamoClient.prototype, 'query').resolves({
            $metadata: {}, Items: [marshall({ id: 'one', enabled: 'Y' })]
        })
        const repository = getRepository(TransformerItem)

        await expect(repository.findOne({ where: { id: 'one' } })).resolves.toEqual({ id: 'one', enabled: true })
        await expect(repository.findOneBy({ id: 'one' })).resolves.toEqual({ id: 'one', enabled: true })

        query.resolves({ $metadata: {}, Items: [] })
        await expect(repository.findOneBy({ id: 'missing' })).resolves.toBeNull()
    })

    it('hydrates query and scan results across pages and preserves projections and cursors', async () => {
        const first = {
            $metadata: {},
            Items: [marshall({ id: 'one', enabled: 'Y', extra: 'retained' })],
            LastEvaluatedKey: marshall({ id: 'one' })
        }
        const next = { $metadata: {}, Items: [marshall({ id: 'two', enabled: 'N' }), marshall({ id: 'three' })] }
        sinon.stub(DynamoClient.prototype, 'query').resolves(first)
        const scan = sinon.stub(DynamoClient.prototype, 'scan').resolves(first)
        scan.onCall(2).resolves(next)
        const repository = getRepository(TransformerItem)
        const expected = { id: 'one', enabled: true, extra: 'retained' }

        const found = await repository.find({ where: { id: 'one' } })
        expect(found[0]).toEqual(expected)
        expect(found).toHaveProperty('lastEvaluatedKey', first.LastEvaluatedKey)

        const scanned = await repository.scan()
        expect(scanned[0]).toEqual(expected)
        expect(scanned.LastEvaluatedKey).toEqual(first.LastEvaluatedKey)

        await expect(repository.findAll()).resolves.toEqual([expected, { id: 'two', enabled: false }, { id: 'three' }])
    })

    it('hydrates the document client results from a batch read', async () => {
        sinon.stub(DynamoClient.prototype, 'batchGet').resolves({
            $metadata: {},
            Responses: { transformer_items: [{ id: 'one', enabled: 'Y' }, { id: 'two', enabled: 'N' }] }
        })
        const repository = getRepository(TransformerItem)

        await expect(repository.batchRead([{ id: 'one' }, { id: 'two' }])).resolves.toEqual([
            { id: 'one', enabled: true },
            { id: 'two', enabled: false }
        ])
    })

    it('streams hydrated items and preserves previously stored boolean indicators', async () => {
        sinon.stub(DynamoClient.prototype, 'scan').resolves({
            $metadata: {},
            Items: [marshall({ id: 'one', enabled: 'Y' }), marshall({ id: 'two', enabled: true })]
        })
        const repository = getRepository(TransformerItem)
        const items = []
        for await (const item of await repository.streamAll()) {
            items.push(item)
        }
        expect(items).toEqual([{ id: 'one', enabled: true }, { id: 'two', enabled: true }])
    })

    it('passes persisted values to the key mapper when deleting a query batch', async () => {
        const scan = sinon.stub(DynamoClient.prototype, 'scan').resolves({ $metadata: {}, Items: [] })
        scan.onFirstCall().resolves({ $metadata: {}, Items: [marshall({ id: 'one', enabled: 'Y' })] })
        const write = sinon.stub(DynamoClient.prototype, 'batchWrite').resolves({ $metadata: {} })
        const keyMapper = sinon.spy(item => ({ id: item.id }))
        const repository = getRepository(TransformerItem)

        await expect(repository.deleteQueryBatch({}, keyMapper)).resolves.toBe(1)
        expect(keyMapper.firstCall.args[0]).toEqual({ id: 'one', enabled: 'Y' })
        expect(write.firstCall.args[0].RequestItems).toEqual({ transformer_items: [{ DeleteRequest: { Key: { id: 'one' } } }] })
    })
})
