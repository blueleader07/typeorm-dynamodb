import { UpdateExpressionOptions } from '../models/UpdateExpressionOptions'
import { conditionParams } from './condition-params'
import { FindOptions } from '../models/FindOptions'
import { buildPartitionKey } from './DynamoGlobalSecondaryIndexHelper'
import { IndexMetadata } from 'typeorm/metadata/IndexMetadata'
import { isNotEmpty } from './DynamoObjectHelper'

const hasSortValue = (sortValues: any) => {
    if (sortValues && sortValues.length > 0) {
        for (const sortValue of sortValues) {
            if (sortValue !== '') {
                return true
            }
        }
    }
}

const indexedWhere = (
    options: FindOptions,
    indices?: IndexMetadata[]
) => {
    indices = indices || []
    const index = indices.find((index) => {
        return index.name === options.index
    })
    const where: any = {}
    if (index && options.where) {
        const columns = index.columns || []
        const partitionKey = buildPartitionKey(columns)
        const values = []
        for (let i = 0; i < columns.length; i += 1) {
            const column = columns[i]
            const value = options.where[column.propertyName]
            values.push(value)
        }
        where[partitionKey] = values.length > 1 ? values.join('#') : values[0]
        if (index.where) {
            const sortColumns = index.where.split('#')
            const sortValues = []
            for (let i = 0; i < sortColumns.length; i += 1) {
                const sortValue = options.where[sortColumns[i]]
                if (sortValue) {
                    sortValues.push(options.where[sortColumns[i]])
                } else {
                    sortValues.push('')
                }
            }
            if (hasSortValue(sortValues)) {
                where[index.where] = sortValues.length > 1 ? sortValues.join('#') : sortValues[0]
            }
        }
    }
    return isNotEmpty(where) ? where : options.where
}

export interface UpdateExpressionParams {
    TableName: string
    Key: any
    UpdateExpression: string
    ExpressionAttributeNames: any
    ExpressionAttributeValues?: Record<string, unknown>
    ConditionExpression?: string
    ReturnValuesOnConditionCheckFailure?: 'ALL_OLD' | 'NONE'
}

export const paramHelper = {
    find (
        tableName: string,
        options: FindOptions,
        indices?: IndexMetadata[]
    ) {
        options.where = indexedWhere(options, indices)
        const params: any = {
            TableName: tableName,
            KeyConditionExpression:
                FindOptions.toKeyConditionExpression(options),
            ExpressionAttributeNames:
                FindOptions.toAttributeNames(options),
            ExpressionAttributeValues:
                FindOptions.toExpressionAttributeValues(options),
            FilterExpression: FindOptions.toFilterExpression(options),
            ProjectionExpression: FindOptions.toProjectionExpression(options),
            ScanIndexForward: options.sort !== 'DESC'
        }
        if (options.index) {
            params.IndexName = options.index
        }
        if (options.limit) {
            params.Limit = options.limit
        }
        if (options.exclusiveStartKey) {
            params.ExclusiveStartKey = options.exclusiveStartKey
        }
        return params
    },
    update (tableName: string, options: UpdateExpressionOptions): UpdateExpressionParams {
        const params: UpdateExpressionParams = {
            TableName: tableName,
            Key: options.where,
            ...UpdateExpressionOptions.build(options)
        }
        if (options.condition) {
            const { ExpressionAttributeNames, ExpressionAttributeValues, ...condition } = conditionParams(options.condition)
            Object.assign(params, condition)
            params.ExpressionAttributeNames = mergePlaceholders(params.ExpressionAttributeNames, ExpressionAttributeNames, 'name')
            params.ExpressionAttributeValues = mergePlaceholders(params.ExpressionAttributeValues ?? {}, ExpressionAttributeValues, 'value')
        }
        if (!Object.keys(params.ExpressionAttributeValues ?? {}).length) {
            delete params.ExpressionAttributeValues
        }
        return params
    }
}

const mergePlaceholders = (base: Record<string, unknown>, extra: Record<string, unknown> | undefined, kind: string) => {
    if (!extra) return base
    for (const key of Object.keys(extra)) {
        if (key in base) {
            throw new Error(`condition ${kind} placeholder ${key} is already used by the update expression`)
        }
    }
    return { ...base, ...extra }
}
