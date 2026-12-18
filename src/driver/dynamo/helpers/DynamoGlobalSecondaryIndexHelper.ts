import { EntityMetadata, ObjectLiteral } from 'typeorm'
import { ColumnMetadata } from 'typeorm/metadata/ColumnMetadata'
import { DynamoDriver } from '../DynamoDriver'
import { v4 } from 'uuid'
import { PlatformTools } from 'typeorm/platform/PlatformTools'
import { IfNotExists } from '../models/IfNotExists'

export const buildPartitionKey = (columns: ColumnMetadata[]) => {
    return columns
        .map((column) => {
            return column.propertyName
        })
        .join('#')
}

const populateCompositeKey = (columns: string[], doc: ObjectLiteral, update: ObjectLiteral | undefined, required: boolean) => {
    if (columns.length < 2) return
    if (update) {
        const removed = columns.find(column => Object.prototype.hasOwnProperty.call(update, column) && update[column] === undefined)
        if (removed !== undefined) throw new Error(`Cannot remove composite index component '${removed}'.`)
    }
    const changed = update ?? (required ? undefined : doc)
    if (changed && !columns.some(column => changed[column] !== undefined)) return

    const conditional = columns.find(column => doc[column] instanceof IfNotExists)
    if (conditional !== undefined) {
        throw new Error(`ifNotExists cannot update composite index component '${conditional}'.`)
    }
    doc[columns.join('#')] = columns.map(column => {
        const value = doc[column]
        if (required && value === undefined) {
            throw new Error(`value not provided for indexed column: ${column}`)
        }
        return value
    }).join('#')
}

export const indexedColumns = (metadata: EntityMetadata, doc: ObjectLiteral, allowPartialUpdate?: boolean, changed = doc) => {
    const indices = metadata.indices || []
    const update = allowPartialUpdate ? changed : undefined
    for (let i = 0; i < indices.length; i += 1) {
        const index = indices[i]
        const columns = index.columns || []
        populateCompositeKey(columns.map(column => column.propertyName), doc, update, true)
        populateCompositeKey((index.where || '').split('#'), doc, update, false)
    }
}

export const populateGeneratedColumns = (
    metadata: EntityMetadata,
    doc: any
) => {
    const generatedColumns = metadata.generatedColumns || []
    for (let i = 0; i < generatedColumns.length; i += 1) {
        const generatedColumn = generatedColumns[i]
        const value = generatedColumn.generationStrategy === 'uuid' ? v4() : 1
        if (generatedColumn.generationStrategy !== 'uuid') {
            console.warn(
                `generationStrategy is not supported by dynamodb: ${generatedColumn.generationStrategy}`
            )
        }
        doc[generatedColumn.propertyName] =
            doc[generatedColumn.propertyName] || value
    }
}

const primaryKeyAttributes = (
    metadata: EntityMetadata,
    driver: DynamoDriver,
    attributeMap: Map<string, any>
) => {
    for (let i = 0; i < metadata.primaryColumns.length; i += 1) {
        const primaryColumn = metadata.primaryColumns[i]
        attributeMap.set(primaryColumn.propertyName, {
            AttributeName: primaryColumn.propertyName,
            AttributeType: driver.normalizeDynamodbType(primaryColumn)
        })
    }
}

const keyAttributes = (
    metadata: EntityMetadata,
    driver: DynamoDriver,
    key: string,
    attributeMap: Map<string, any>
) => {
    if (key.includes('#')) {
        attributeMap.set(key, {
            AttributeName: key,
            AttributeType: 'S'
        })
    } else {
        const column = metadata.columns.find((column) => {
            return column.propertyName === key
        })
        if (column) {
            attributeMap.set(key, {
                AttributeName: key,
                AttributeType: driver.normalizeDynamodbType(column)
            })
        }
    }
}

const partitionKeyAttributes = (
    metadata: EntityMetadata,
    driver: DynamoDriver,
    attributeMap: Map<string, any>
) => {
    const indices = metadata.indices || []
    for (let i = 0; i < indices.length; i += 1) {
        const index = indices[i]
        const columns = index.columns || []
        const partitionKey = buildPartitionKey(columns)
        keyAttributes(metadata, driver, partitionKey, attributeMap)
        const sortKey = index.where || ''
        keyAttributes(metadata, driver, sortKey, attributeMap)
    }
}

export const buildAttributeDefinitions = (
    metadata: EntityMetadata,
    driver: DynamoDriver
) => {
    const attributeMap = new Map()
    primaryKeyAttributes(metadata, driver, attributeMap)
    partitionKeyAttributes(metadata, driver, attributeMap)
    return Array.from(attributeMap.values())
}

export const buildGlobalSecondaryIndexes = (metadata: EntityMetadata) => {
    const globalSecondaryIndexes: any[] = []
    const indices = metadata.indices || []
    for (let i = 0; i < indices.length; i += 1) {
        const index = indices[i]
        const globalSecondaryIndex: any = {}
        globalSecondaryIndex.IndexName = index.name
        globalSecondaryIndex.KeySchema = []
        const columns = index.columns || []
        const partitionKey = buildPartitionKey(columns)
        globalSecondaryIndex.KeySchema.push({
            AttributeName: partitionKey,
            KeyType: 'HASH'
        })
        const sortKey = index.where || ''
        if (sortKey) {
            globalSecondaryIndex.KeySchema.push({
                AttributeName: sortKey,
                KeyType: 'RANGE'
            })
        }
        globalSecondaryIndex.Projection = {
            ProjectionType: 'ALL'
        }
        globalSecondaryIndexes.push(globalSecondaryIndex)
    }
    return globalSecondaryIndexes.length > 0
        ? globalSecondaryIndexes
        : undefined
}

const wait = (seconds: number) => {
    return new Promise((resolve: any) => {
        setTimeout(function () {
            resolve()
        }, seconds)
    })
}

export const waitUntilActive = async (db: any, tableName: string) => {
    let retries = 10
    while (retries > 0) {
        try {
            const result = await db
                .describeTable({
                    TableName: tableName
                })
            const status = result.Table.TableStatus
            if (status === 'ACTIVE') {
                break
            }
            await wait(10)
        } catch (error) {
            const _error: any = error
            PlatformTools.logError(
                `failed to describe table: ${tableName}`,
                _error
            )
        }
        retries -= 1
    }
}

export const updateGlobalSecondaryIndexes = async (
    db: any,
    tableName: string,
    attributeDefinitions: any[],
    globalSecondaryIndexes: any[]
) => {
    try {
        const existing = await db
            .describeTable({
                TableName: tableName
            })
        const existingGlobalSecondaryIndexes =
            existing.Table.GlobalSecondaryIndexes || []
        const map = new Map()
        existingGlobalSecondaryIndexes.forEach(
            (existingGlobalSecondaryIndex: any) => {
                map.set(
                    existingGlobalSecondaryIndex.IndexName,
                    existingGlobalSecondaryIndex
                )
            }
        )
        for (let i = 0; i < globalSecondaryIndexes.length; i += 1) {
            const globalSecondaryIndex = globalSecondaryIndexes[i]
            const existing = map.get(globalSecondaryIndex.IndexName)
            if (existing) {
                // has anything changed?
                const keySchemaChanged =
                    JSON.stringify(existing.KeySchema) !==
                    JSON.stringify(globalSecondaryIndex.KeySchema)
                const projectionChanged =
                    JSON.stringify(existing.Projection) !==
                    JSON.stringify(globalSecondaryIndex.Projection)
                if (keySchemaChanged || projectionChanged) {
                    await deleteGlobalSecondaryIndex(
                        db,
                        tableName,
                        globalSecondaryIndex.IndexName
                    )
                    await addGlobalSecondaryIndex(
                        db,
                        tableName,
                        attributeDefinitions,
                        globalSecondaryIndex
                    )
                }
            } else {
                await addGlobalSecondaryIndex(
                    db,
                    tableName,
                    attributeDefinitions,
                    globalSecondaryIndex
                )
            }
            map.delete(globalSecondaryIndex.IndexName)
        }
        const deletedIndexes = Array.from(map.values())
        for (let i = 0; i < deletedIndexes.length; i += 1) {
            const deletedIndex = deletedIndexes[i]
            await deleteGlobalSecondaryIndex(
                db,
                tableName,
                deletedIndex.IndexName
            )
        }
    } catch (error) {
        const _error: any = error
        PlatformTools.logError('failed to update table indexes.', _error)
    }
}

export const deleteGlobalSecondaryIndex = async (
    db: any,
    tableName: string,
    indexName: string
) => {
    try {
        PlatformTools.logInfo('deleting index:', indexName)
        await db
            .updateTable({
                TableName: tableName,
                GlobalSecondaryIndexUpdates: [
                    {
                        Delete: { IndexName: indexName }
                    }
                ]
            })
        await waitUntilActive(db, tableName)
    } catch (error) {
        const _error: any = error
        PlatformTools.logError(`failed to update table: ${tableName}`, _error)
    }
}

export const addGlobalSecondaryIndex = async (
    db: any,
    tableName: string,
    attributeDefinitions: any[],
    globalSecondaryIndex: any
) => {
    try {
        PlatformTools.logInfo('creating index:', globalSecondaryIndex.IndexName)
        await db
            .updateTable({
                TableName: tableName,
                AttributeDefinitions: attributeDefinitions,
                GlobalSecondaryIndexUpdates: [
                    {
                        Create: {
                            KeySchema: globalSecondaryIndex.KeySchema,
                            Projection: globalSecondaryIndex.Projection,
                            IndexName: globalSecondaryIndex.IndexName
                        }
                    }
                ]
            })
        await waitUntilActive(db, tableName)
    } catch (error) {
        const _error: any = error
        PlatformTools.logError(
            `failed to create index: ${globalSecondaryIndex.IndexName}`,
            _error
        )
    }
}
