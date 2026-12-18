import expect from 'expect'
import { BeginsWith, FindOptions, UpdateExpressionOptions, ifNotExists, isConditionalCheckFailed, paramHelper } from '../../src'
import { IndexMetadata } from 'typeorm/metadata/IndexMetadata.js'

const MACHINE_ID = '9117e83c-6e58-424b-9650-6027c8b67386'
const MONTH_ID = `${MACHINE_ID}-2020-12`
const VARIANCE = 'WEEKDAY'
const DAY = '2020-11-27'

describe('param-helper', () => {
    it('find', async (): Promise<any> => {
        /** given: **/
        const options = new FindOptions()
        options.index = 'machineIdIndex'
        options.where = {
            machineId: MACHINE_ID
        }

        /** when: **/
        const params = paramHelper.find('local-toucan-scores', options)

        /** then: **/
        expect(params).toEqual({
            ExpressionAttributeNames: {
                '#machineId': 'machineId'
            },
            ExpressionAttributeValues: {
                ':machineId': { S: '9117e83c-6e58-424b-9650-6027c8b67386' }
            },
            IndexName: 'machineIdIndex',
            KeyConditionExpression: '#machineId = :machineId',
            ScanIndexForward: true,
            TableName: 'local-toucan-scores'
        })
    })

    it('find beginsWith', async (): Promise<any> => {
        /** given: **/
        const options = new FindOptions()
        options.index = 'searchByNameIndex'
        options.where = {
            searchInitial: 'm',
            searchName: BeginsWith('my-machine')
        }
        const indices = [{
            name: 'searchByNameIndex',
            columns: [{
                propertyName: 'searchInitial'
            }],
            where: 'searchName'
        } as IndexMetadata]

        /** when: **/
        const params = paramHelper.find('local-toucan-scores', options, indices)

        /** then: **/
        expect(params).toEqual({
            ExpressionAttributeNames: {
                '#searchInitial': 'searchInitial',
                '#searchName': 'searchName'
            },
            ExpressionAttributeValues: {
                ':searchInitial': { S: 'm' },
                ':searchName': { S: 'my-machine' }
            },
            IndexName: 'searchByNameIndex',
            KeyConditionExpression: '#searchInitial = :searchInitial and begins_with(#searchName, :searchName)',
            ScanIndexForward: true,
            TableName: 'local-toucan-scores'
        })
    })

    it('find with multiple where filters', async (): Promise<any> => {
        /** given: **/
        const options = new FindOptions()
        options.index = 'monthIdIndex'
        options.where = {
            monthId: MONTH_ID,
            variance: VARIANCE
        }

        /** when: **/
        const params = paramHelper.find('local-toucan-scores', options)

        /** then: **/
        expect(params).toEqual({
            ExpressionAttributeNames: {
                '#monthId': 'monthId',
                '#variance': 'variance'
            },
            ExpressionAttributeValues: {
                ':monthId': { S: MONTH_ID },
                ':variance': { S: VARIANCE }
            },
            IndexName: 'monthIdIndex',
            KeyConditionExpression: '#monthId = :monthId and #variance = :variance',
            ScanIndexForward: true,
            TableName: 'local-toucan-scores'
        })
    })
    it('update with ADD', async (): Promise<any> => {
        /** given: **/
        const options = new UpdateExpressionOptions()
        options.addValues = {
            total: 1,
            count: 1
        }
        options.where = {
            machineId: MACHINE_ID,
            day: DAY
        }

        /** when: **/
        const params = paramHelper.update('local-toucan-score-totals', options)

        /** then: **/
        expect(params).toEqual({
            TableName: 'local-toucan-score-totals',
            Key: {
                machineId: MACHINE_ID,
                day: DAY
            },
            UpdateExpression: 'ADD #total :total, #count :count',
            ExpressionAttributeNames: {
                '#total': 'total',
                '#count': 'count'
            },
            ExpressionAttributeValues: {
                ':total': 1,
                ':count': 1
            }
        })
    })

    it('update with SET', async (): Promise<any> => {
        /** given: **/
        const options = new UpdateExpressionOptions()
        options.setValues = {
            status: 'failed',
            error: 'some error occurred',
            invoiceIdAndStatus: '123-failed'
        }
        options.where = {
            invoiceId: 123
        }

        /** when: **/
        const params = paramHelper.update('local-toucan-score-totals', options)

        /** then: **/
        expect(params).toEqual({
            TableName: 'local-toucan-score-totals',
            Key: {
                invoiceId: 123
            },
            UpdateExpression: 'SET #status = :status, #error = :error, #invoiceIdAndStatus = :invoiceIdAndStatus',
            ExpressionAttributeNames: {
                '#status': 'status',
                '#error': 'error',
                '#invoiceIdAndStatus': 'invoiceIdAndStatus'
            },
            ExpressionAttributeValues: {
                ':status': 'failed',
                ':error': 'some error occurred',
                ':invoiceIdAndStatus': '123-failed'
            }
        })
    })

    it('update with a condition', async (): Promise<any> => {
        /** given: **/
        const options = new UpdateExpressionOptions()
        options.setValues = { status: 'running' }
        options.where = { id: 'job-1' }
        options.condition = {
            expression: '#current = :queued AND (attribute_not_exists(#lease) OR #lease < :now)',
            names: { '#current': 'status', '#lease': 'leaseUntil' },
            values: { ':queued': 'queued', ':now': 100 }
        }

        /** when: **/
        const params = paramHelper.update('local-jobs', options)

        /** then: **/
        expect(params).toEqual({
            TableName: 'local-jobs',
            Key: { id: 'job-1' },
            UpdateExpression: 'SET #status = :status',
            ConditionExpression: '#current = :queued AND (attribute_not_exists(#lease) OR #lease < :now)',
            ExpressionAttributeNames: { '#status': 'status', '#current': 'status', '#lease': 'leaseUntil' },
            ExpressionAttributeValues: { ':status': 'running', ':queued': 'queued', ':now': 100 }
        })
    })

    it('update rejects condition placeholders that collide with the update', async (): Promise<any> => {
        const options = new UpdateExpressionOptions()
        options.setValues = { status: 'running' }
        options.where = { id: 'job-1' }
        options.condition = { expression: '#status = :status', names: { '#status': 'status' }, values: { ':status': 'queued' } }

        expect(() => paramHelper.update('local-jobs', options)).toThrow('condition name placeholder #status')
    })

    it('combines ifNotExists fallbacks with SET, ADD, and a condition using distinct safe aliases', () => {
        const options = {
            where: { id: 'account-1' },
            setValues: {
                status: ifNotExists('active'),
                'credit-limit': ifNotExists(0),
                credit_limit: ifNotExists(false),
                updatedAt: '2026-12-18'
            },
            addValues: { count: 1 },
            condition: { expression: '#owner = :owner', names: { '#owner': 'owner' }, values: { ':owner': 'team' } }
        }
        const params = paramHelper.update('accounts', options)

        expect(params).toEqual({
            TableName: 'accounts',
            Key: { id: 'account-1' },
            UpdateExpression: 'SET #status = if_not_exists(#status, :status), #credit_limit = if_not_exists(#credit_limit, :credit_limit), #credit_limit_2 = if_not_exists(#credit_limit_2, :credit_limit_2), #updatedAt = :updatedAt ADD #count :count',
            ConditionExpression: '#owner = :owner',
            ExpressionAttributeNames: {
                '#status': 'status', '#credit_limit': 'credit-limit', '#credit_limit_2': 'credit_limit',
                '#updatedAt': 'updatedAt', '#count': 'count', '#owner': 'owner'
            },
            ExpressionAttributeValues: {
                ':status': 'active', ':credit_limit': 0, ':credit_limit_2': false,
                ':updatedAt': '2026-12-18', ':count': 1, ':owner': 'team'
            }
        })
        expect(options.addValues).toEqual({ count: 1 })
        expect(paramHelper.update('accounts', options)).toEqual(params)
    })

    it('rejects missing fallbacks, ifNotExists in ADD, and overlapping update actions', () => {
        expect(() => ifNotExists(undefined)).toThrow('requires a fallback value')
        expect(() => paramHelper.update('accounts', {
            where: { id: 'one' }, addValues: { count: ifNotExists(0) }
        })).toThrow('ifNotExists can only be used in setValues')
        expect(() => paramHelper.update('accounts', {
            where: { id: 'one' }, addValues: { count: 1 }, setValues: { count: ifNotExists(0) }
        })).toThrow("Attribute 'count' appears in both SET and ADD")
    })

    it('preserves remove paths and aliases special names without sending unused values', () => {
        expect(paramHelper.update('accounts', {
            where: { id: 'one' }, setValues: { 'old-status': undefined, 'details[0].source': undefined }
        })).toEqual({
            TableName: 'accounts', Key: { id: 'one' }, UpdateExpression: 'REMOVE #old_status, #details[0].#source',
            ExpressionAttributeNames: { '#old_status': 'old-status', '#details': 'details', '#source': 'source' }
        })
    })

    it('update rejects condition value placeholders that collide with the update', async (): Promise<any> => {
        const options = new UpdateExpressionOptions()
        options.setValues = { status: 'running' }
        options.where = { id: 'job-1' }
        options.condition = { expression: '#current = :status', names: { '#current': 'status' }, values: { ':status': 'queued' } }

        expect(() => paramHelper.update('local-jobs', options)).toThrow('condition value placeholder :status')
    })

    it('recognises failed conditions on single writes and transactions', async (): Promise<any> => {
        expect(isConditionalCheckFailed({ name: 'ConditionalCheckFailedException' })).toBe(true)
        expect(isConditionalCheckFailed({
            name: 'TransactionCanceledException',
            CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }]
        })).toBe(true)
        expect(isConditionalCheckFailed({ name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ThrottlingError' }] })).toBe(false)
        expect(isConditionalCheckFailed(new Error('boom'))).toBe(false)
        expect(isConditionalCheckFailed(undefined)).toBe(false)
    })
})
