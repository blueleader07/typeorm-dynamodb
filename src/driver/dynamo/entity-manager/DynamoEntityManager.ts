/**
 * Entity manager supposed to work with any entity, automatically find its repository and call its methods,
 * whatever entity type are you passing.
 *
 * This implementation is used for DynamoDB driver which has some specifics in its EntityManager.
 */
import { EntityManager } from 'typeorm/entity-manager/EntityManager'
import { EntityTarget } from 'typeorm/common/EntityTarget'
import { ObjectId } from 'typeorm/driver/mongodb/typings'
import { ObjectLiteral } from 'typeorm/common/ObjectLiteral'
import { FindOptionsUtils } from 'typeorm/find-options/FindOptionsUtils'
import { FindOneOptions } from 'typeorm/find-options/FindOneOptions'
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity'
import { DeleteResult } from 'typeorm/query-builder/result/DeleteResult'
import { TypeORMError } from 'typeorm/error/TypeORMError'
import { DynamoQueryRunner } from '../DynamoQueryRunner'
import { DynamoDriver } from '../DynamoDriver'
import { parseRemovePath, UpdateExpressionOptions } from '../models/UpdateExpressionOptions'
import { IfNotExists, ifNotExists } from '../models/IfNotExists'
import { ConditionalWriteOptions, WriteCondition } from '../models/WriteCondition'
import { paramHelper } from '../helpers/param-helper'
import {
    indexedColumns,
    populateGeneratedColumns
} from '../helpers/DynamoGlobalSecondaryIndexHelper'
import { FindOptions } from '../models/FindOptions'
import { FindOptionsWhere } from 'typeorm/find-options/FindOptionsWhere'
import { ScanOptions } from '../models/ScanOptions'
import { dynamoBatchHelper } from '../helpers/DynamoBatchHelper'
import { BatchWriteItem } from '../models/BatchWriteItem'
import { DataSource } from 'typeorm/data-source'
import { EntityMetadata } from 'typeorm/metadata/EntityMetadata'
import { ColumnMetadata } from 'typeorm/metadata/ColumnMetadata'
import { FindOperator, QueryRunner, QueryRunnerProviderAlreadyReleasedError } from 'typeorm'
import { isEmpty } from '../helpers/DynamoObjectHelper'
import { getDocumentClient } from '../DynamoClient'
import { unmarshall } from '@aws-sdk/util-dynamodb'
import { AttributeValue } from '@aws-sdk/client-dynamodb'
import { PagingAndSortingRepository } from '../repository/PagingAndSortingRepository'

/**
 * Function type that extracts key fields from an entity for DynamoDB operations.
 * Takes an entity object and returns an object containing only the key fields.
 */
export type KeyMapper = (entity: ObjectLiteral) => ObjectLiteral

// todo: we should look at the @PrimaryKey on the entity
const DEFAULT_KEY_MAPPER = (item: any) => {
    return {
        id: item.id
    }
}

const unmarshallAll = (items?: any[]) => {
    return (items || []).map(item => unmarshall(item))
}

export class DynamoEntityManager extends EntityManager {
    declare readonly queryRunner?: DynamoQueryRunner

    get dynamodbQueryRunner (): DynamoQueryRunner {
        const runner = this.queryRunner
        if (runner?.isReleased) throw new QueryRunnerProviderAlreadyReleasedError()
        return runner ?? (this.connection.driver as unknown as DynamoDriver).queryRunner!
    }

    // -------------------------------------------------------------------------
    // Constructor
    // -------------------------------------------------------------------------

    constructor (connection: DataSource, queryRunner?: QueryRunner) {
        super(connection, queryRunner)
    }

    getRepository<Entity extends ObjectLiteral> (target: EntityTarget<Entity>): PagingAndSortingRepository<Entity> {
        return new PagingAndSortingRepository(target, this, this.queryRunner)
    }

    // -------------------------------------------------------------------------
    // Overridden Methods
    // -------------------------------------------------------------------------

    createDefaultKeyMapper<Entity> (target: EntityTarget<Entity>) {
        const metadata = this.connection.getMetadata(target)

        return (entity: ObjectLiteral) => {
            const keys: any = {}
            for (let i = 0; i < metadata.primaryColumns.length; i++) {
                const primaryColumn = metadata.primaryColumns[i]
                const propertyName = primaryColumn.propertyName
                keys[propertyName] = entity[propertyName]
            }
            return keys
        }
    }

    async update<Entity> (
        entityClassOrName: EntityTarget<Entity>,
        options: UpdateExpressionOptions
    ) {
        const metadata = this.connection.getMetadata(entityClassOrName)
        const where = this.serializeValues(metadata, options.where)
        const assignments = this.serializeValues(metadata, options.setValues)
        const addValues = this.serializeValues(metadata, options.addValues)
        const setValues = assignments && { ...assignments, ...where }
        // Include both explicit paths and undefined entries in ADD when validating index sources.
        const removals = Object.entries(addValues ?? {}).filter(([, value]) => value === undefined)
        const explicitRemovalRoots = (options.remove ?? []).map(path => parseRemovePath(path)[0].attribute)
        for (const root of explicitRemovalRoots) removals.push([root, undefined])
        for (const primaryColumn of metadata.primaryColumns) {
            const key = primaryColumn.propertyName
            if (assignments?.[key] instanceof IfNotExists) {
                throw new Error(`ifNotExists cannot update primary key '${key}'.`)
            }
            if (explicitRemovalRoots.includes(key)) throw new TypeORMError(`Cannot remove primary key '${key}'.`)
        }
        if (setValues || removals.length) {
            const changes = { ...assignments, ...Object.fromEntries(removals) }
            indexedColumns(metadata, setValues ?? {}, true, changes)
        }
        if (setValues) {
            for (const primaryColumn of metadata.primaryColumns) {
                delete setValues[primaryColumn.propertyName]
            }
        }
        const params = paramHelper.update(metadata.tablePath, {
            ...options, where, setValues, addValues
        })

        // Use the query runner's updateOne method to support transactions
        return this.dynamodbQueryRunner.updateOne(params)
    }

    /**
     * Finds entities that match given find options or conditions.
     */
    async find<Entity> (
        entityClassOrName: EntityTarget<Entity>,
        options?: FindOptions | any
    ): Promise<Entity[]> {
        const metadata = this.connection.getMetadata(entityClassOrName)
        const results = await this.readPage(metadata, options || {})
        const items = this.hydrateItems(metadata, unmarshallAll(results.Items)) as Entity[]
        return Object.assign(items, { lastEvaluatedKey: results.LastEvaluatedKey })
    }

    private readPage (metadata: EntityMetadata, options: FindOptions, cursor?: Record<string, AttributeValue>) {
        const dbClient = getDocumentClient()
        const params = this.findParams(metadata, options)
        if (cursor) params.ExclusiveStartKey = cursor
        return isEmpty(options.where) ? dbClient.scan(params) : dbClient.query(params)
    }

    private findParams (metadata: EntityMetadata, options: FindOptions) {
        return paramHelper.find(metadata.tablePath, {
            ...options, where: this.serializeValues(metadata, options.where)
        }, metadata.indices)
    }

    private serializeValue (column: ColumnMetadata, value: unknown): unknown {
        if (value instanceof IfNotExists) {
            return ifNotExists(this.connection.driver.preparePersistentValue(value.fallback, column))
        }
        if (value instanceof FindOperator) {
            const operand = value.child ?? value.value
            const serialized = value.multipleParameters && Array.isArray(operand)
                ? operand.map(part => this.serializeValue(column, part))
                : this.serializeValue(column, operand)
            return new FindOperator(value.type, serialized, value.useParameter, value.multipleParameters,
                value.getSql, value.objectLiteralParameters)
        }
        return this.connection.driver.preparePersistentValue(value, column)
    }

    private serializeValues (metadata: EntityMetadata, values: ObjectLiteral): ObjectLiteral
    private serializeValues (metadata: EntityMetadata, values: ObjectLiteral | undefined): ObjectLiteral | undefined
    private serializeValues (metadata: EntityMetadata, values: ObjectLiteral | undefined) {
        if (!values || typeof values !== 'object') return values
        const serialized = { ...values }
        for (const column of metadata.columns) {
            if (!column.transformer) continue
            const value = column.getEntityValue(values)
            if (value === undefined) continue
            let target = serialized
            for (const property of column.embeddedMetadata?.parentPropertyNames ?? []) {
                target[property] = { ...target[property] }
                target = target[property]
            }
            target[column.propertyName] = this.serializeValue(column, value)
        }
        return serialized
    }

    private hydrateItems (metadata: EntityMetadata, items: ObjectLiteral[]): ObjectLiteral[] {
        const columns = metadata.columns.filter(column => column.transformer)
        for (const item of items) {
            for (const column of columns) {
                const value = column.getEntityValue(item)
                if (value !== undefined) {
                    column.setEntityValue(item, this.connection.driver.prepareHydratedValue(value, column))
                }
            }
        }
        return items
    }

    /**
     * Finds entities that match given find options or conditions.
     */
    async findAll<Entity> (
        entityClassOrName: EntityTarget<Entity>,
        options?: FindOptions
    ): Promise<Entity[]> {
        options = options || {}
        const limit = options.limit
        if (limit !== undefined && limit <= 0) {
            return []
        }
        const dbClient = getDocumentClient()
        const metadata = this.connection.getMetadata(entityClassOrName)
        const params = this.findParams(metadata, options)
        let remaining = limit
        let items: any[] = []
        let results = isEmpty(options.where)
            ? await dbClient.scan(params)
            : await dbClient.query(params)
        items = items.concat(unmarshallAll(results.Items || []))
        if (remaining !== undefined) {
            remaining -= (results.Items || []).length
        }
        while (
            results.LastEvaluatedKey &&
            (remaining === undefined || remaining > 0)
        ) {
            params.ExclusiveStartKey = results.LastEvaluatedKey
            if (remaining !== undefined) {
                params.Limit = remaining
            }
            results = isEmpty(options.where)
                ? await dbClient.scan(params)
                : await dbClient.query(params)
            items = items.concat(unmarshallAll(results.Items || []))
            if (remaining !== undefined) {
                remaining -= (results.Items || []).length
            }
        }
        return this.hydrateItems(metadata, items) as Entity[]
    }

    async scan<Entity> (
        entityClassOrName: EntityTarget<Entity>,
        options?: ScanOptions
    ) {
        options = options || {}
        const dbClient = getDocumentClient()
        const metadata = this.connection.getMetadata(entityClassOrName)
        const params: any = {
            TableName: metadata.tablePath
            // IndexName: findOptions.index,
            // KeyConditionExpression: FindOptions.toKeyConditionExpression(findOptions.where),
            // ExpressionAttributeValues: FindOptions.toExpressionAttributeValues(findOptions.where)
        }
        if (options.limit) {
            params.Limit = options.limit
        }
        if (options.exclusiveStartKey) {
            params.ExclusiveStartKey = options.exclusiveStartKey
        }
        const results: any = await dbClient.scan(params)
        const items = this.hydrateItems(metadata, unmarshallAll(results.Items))
        return Object.assign(items, { LastEvaluatedKey: results.LastEvaluatedKey })
    }

    /**
     * Finds first entity that matches given conditions and/or find options.
     */
    async findOne<Entity> (
        entityClass: EntityTarget<Entity>,
        options: FindOneOptions<Entity> | string
    ): Promise<Entity | null> {
        const dbClient = getDocumentClient()
        const metadata = this.connection.getMetadata(entityClass)
        const id = typeof options === 'string' ? options : undefined
        const findOneOptionsOrConditions = options as any
        let findOptions
        if (FindOptionsUtils.isFindOneOptions(findOneOptionsOrConditions)) {
            findOptions = new FindOptions()
            findOptions.where = findOneOptionsOrConditions.where
            findOptions.limit = 1
        } else {
            findOptions = new FindOptions()
            findOptions.where = { id }
            findOptions.limit = 1
        }
        const params = this.findParams(metadata, findOptions)
        const results = await dbClient.query(params)
        const items = this.hydrateItems(metadata, unmarshallAll(results.Items))
        return (items[0] as Entity | undefined) ?? null
    }

    /**
     * Finds first entity that matches given conditions and/or find options.
     */
    async findOneBy<Entity> (
        entityClass: EntityTarget<Entity>,
        options: FindOptionsWhere<Entity>
    ): Promise<Entity | null> {
        const dbClient = getDocumentClient()
        const metadata = this.connection.getMetadata(entityClass)
        const findOptions = new FindOptions()
        findOptions.where = options
        findOptions.limit = 1
        const params = this.findParams(metadata, findOptions)
        const results = await dbClient.query(params)
        const items = this.hydrateItems(metadata, unmarshallAll(results.Items))
        return (items[0] as Entity | undefined) ?? null
    }

    /**
     * Put a given entity into the database.
     * Unlike save method executes a primitive operation without cascades, relations and other operations included.
     * Executes fast and efficient INSERT query.
     * Replaces an existing item with the same primary key.
     * You can execute bulk inserts using this method.
     */
    async put<Entity> (
        target: EntityTarget<Entity>,
        entity: ObjectLiteral | ObjectLiteral[]
    ): Promise<any | any[]> {
        if (Array.isArray(entity)) {
            return this.putMany(target, entity)
        } else {
            return this.putOne(target, entity)
        }
    }

    async delete<Entity> (
        targetOrEntity: EntityTarget<Entity>,
        criteria:
            | string
            | string[]
            | number
            | number[]
            | Date
            | Date[]
            | ObjectId
            | ObjectId[]
            | any
    ): Promise<DeleteResult> {
        if (Array.isArray(criteria)) {
            await this.deleteMany(targetOrEntity, criteria)
        } else {
            await this.deleteOne(targetOrEntity, criteria)
        }
        return {
            raw: {}
        }
    }

    /**
     * Deletes all rows from the table, or rows matching the given options.
     * Alias for deleteAllBy with empty options when no options provided.
     * 
     * @param target - The entity class or table name
     * @param options - Optional FindOptions to filter which rows to delete (if omitted, deletes ALL rows)
     * @param keyMapper - Optional function to extract keys from items (defaults to using primary key columns)
     * @returns Promise<DeleteResult> with the count of deleted rows
     */
    override async deleteAll<Entity extends ObjectLiteral> (
        target: EntityTarget<Entity>,
        options?: FindOptions,
        keyMapper?: KeyMapper
    ): Promise<DeleteResult> {
        return this.deleteAllBy(target, options || {}, keyMapper)
    }

    /**
     * DynamoDB-specific method to delete all rows matching the given options.
     * Returns a DeleteResult with the count of deleted rows.
     */
    async deleteAllBy<Entity> (
        target: EntityTarget<Entity>,
        options: FindOptions,
        keyMapper?: KeyMapper
    ): Promise<DeleteResult> {
        options.limit = options.limit || 500
        const deletedCount = await this.deleteQueryBatch(target, options, keyMapper)
        return {
            raw: [],
            affected: deletedCount
        } as DeleteResult
    }

    async deleteQueryBatch<Entity> (
        target: EntityTarget<Entity>,
        options: FindOptions,
        keyMapper?: KeyMapper
    ): Promise<number> {
        const metadata = this.connection.getMetadata(target)
        const runner = this.dynamodbQueryRunner
        const mapKey = keyMapper || DEFAULT_KEY_MAPPER
        let count = 0
        let page = await this.readPage(metadata, options || {})
        for (;;) {
            // These items are already in their persisted representation.
            const keys = unmarshallAll(page.Items).map(mapKey)
            await runner.deleteMany(metadata.tablePath, keys)
            count += keys.length
            if (!page.LastEvaluatedKey) return count
            page = await this.readPage(metadata, options || {}, page.LastEvaluatedKey)
        }
    }

    /**
     * Delete multiple documents on DynamoDB.
     */
    deleteMany<Entity> (
        entityClassOrName: EntityTarget<Entity>,
        keys: QueryDeepPartialEntity<Entity>[]
    ): Promise<void> {
        const metadata = this.connection.getMetadata(entityClassOrName)
        return this.dynamodbQueryRunner.deleteMany(metadata.tablePath, keys.map(key => this.serializeValues(metadata, key)))
    }

    /**
     * Delete a document on DynamoDB.
     */
    deleteOne<Entity> (
        entityClassOrName: EntityTarget<Entity>,
        key: ObjectLiteral,
        options?: ConditionalWriteOptions
    ): Promise<void> {
        const metadata = this.connection.getMetadata(entityClassOrName)
        return this.dynamodbQueryRunner.deleteOne(metadata.tablePath, this.serializeValues(metadata, key), options?.condition)
    }

    conditionCheck<Entity> (
        entityClassOrName: EntityTarget<Entity>,
        key: ObjectLiteral,
        condition: WriteCondition
    ): Promise<void> {
        const metadata = this.connection.getMetadata(entityClassOrName)
        return this.dynamodbQueryRunner.conditionCheck(metadata.tablePath, this.serializeValues(metadata, key), condition)
    }

    /**
     * Put an array of documents into DynamoDB.
     */
    putMany<Entity> (
        entityClassOrName: EntityTarget<Entity>,
        docs: ObjectLiteral[]
    ): Promise<void> {
        const metadata = this.connection.getMetadata(entityClassOrName)
        return this.dynamodbQueryRunner.putMany(metadata.tablePath, docs.map(doc => this.serializeItem(metadata, doc)))
    }

    /**
     * Put a single document into DynamoDB.
     */
    async putOne<Entity> (
        entityClassOrName: EntityTarget<Entity>,
        doc: ObjectLiteral,
        options?: ConditionalWriteOptions & { ifAbsent?: boolean }
    ): Promise<ObjectLiteral> {
        const metadata = this.connection.getMetadata(entityClassOrName)
        if (options?.ifAbsent && options.condition) throw new TypeORMError('Use either ifAbsent or a custom condition.')
        const condition = options?.ifAbsent ? metadata.primaryColumns[0].propertyName : options?.condition
        await this.dynamodbQueryRunner.putOne(metadata.tablePath, this.serializeItem(metadata, doc), condition)
        return doc
    }

    private serializeItem (metadata: EntityMetadata, doc: ObjectLiteral): ObjectLiteral {
        populateGeneratedColumns(metadata, doc)
        const item = this.serializeValues(metadata, doc)
        indexedColumns(metadata, item)
        for (const key of Object.keys(item)) {
            if (key.includes('#')) doc[key] = item[key]
        }
        return item
    }

    /**
     * Read from DynamoDB in batches.
     */
    async batchRead<Entity> (
        entityClassOrName: EntityTarget<Entity>,
        keys: ObjectLiteral[]
    ) {
        const dbClient = getDocumentClient()
        const metadata = this.connection.getMetadata(entityClassOrName)
        const batches = dynamoBatchHelper.batch(keys, 100)
        let items: any[] = []
        for (let i = 0; i < batches.length; i++) {
            const batch = batches[i]
            const requestItems: any = {}
            requestItems[metadata.tablePath] = {
                Keys: batch.map(key => this.serializeValues(metadata, key))
            }
            const response = await dbClient
                .batchGet({
                    RequestItems: requestItems
                })
            items = items.concat(response.Responses?.[metadata.tablePath] || [])
        }
        return this.hydrateItems(metadata, items)
    }

    /**
     * Put an array of documents into DynamoDB in batches.
     */
    // TODO: ... how do we update the indexColumn values here ... ?
    async batchWrite<Entity> (
        entityClassOrName: EntityTarget<Entity>,
        writes: BatchWriteItem[]
    ) {
        const metadata = this.connection.getMetadata(entityClassOrName)
        const runner = this.dynamodbQueryRunner
        if (runner.isTransactionActive) {
            for (const write of writes) {
                if (write.type === 'PutRequest') await runner.putOne(metadata.tablePath, write.item)
                else await runner.deleteOne(metadata.tablePath, write.item)
            }
            return
        }
        const dbClient = getDocumentClient()
        const batches = dynamoBatchHelper.batch(writes, 25)
        for (let i = 0; i < batches.length; i++) {
            const batch = batches[i]
            const requestItems: any = {}
            requestItems[metadata.tablePath] = batch.map(write => write.type === 'PutRequest'
                ? { PutRequest: { Item: write.item } }
                : { DeleteRequest: { Key: write.item } })
            await dbClient
                .batchWrite({
                    RequestItems: requestItems
                })
        }
    }

    /**
     * Execute a statement on DynamoDB.
     */
    async executeStatement (
        statement: string,
        params?: any[],
        nextToken?: string
    ) {
        if (this.dynamodbQueryRunner.isTransactionActive) {
            throw new TypeORMError('PartiQL statements are not supported in a repository transaction.')
        }
        const dbClient = getDocumentClient()
        return dbClient.executeStatement({
            Statement: statement,
            Parameters: params,
            NextToken: nextToken
        })
    }
}
