import { NumberValue } from '@aws-sdk/lib-dynamodb'

/** Copy a DocumentClient request before deferring its serialization until commit. */
export function snapshotDynamoValue<T> (value: T): T
export function snapshotDynamoValue (value: unknown): unknown {
    if (value === null || typeof value !== 'object') return value
    if (value instanceof NumberValue) return NumberValue.from(value.toString())
    if (Buffer.isBuffer(value)) return Buffer.from(value)
    if (value instanceof ArrayBuffer) return value.slice(0)
    if (ArrayBuffer.isView(value)) {
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
        const View = value.constructor as new (buffer: ArrayBuffer) => ArrayBufferView
        return new View(bytes.buffer)
    }
    // Blob and File data are immutable. Boxed primitives marshal as their scalar values.
    if (value instanceof Blob) return value
    if (value instanceof Number || value instanceof Boolean || value instanceof String) return value.valueOf()
    if (Array.isArray(value)) return value.map(snapshotDynamoValue)
    if (value instanceof Set) return new Set(Array.from(value, snapshotDynamoValue))
    if (value instanceof Map) return new Map(Array.from(value, ([key, item]) => [key, snapshotDynamoValue(item)]))

    // DocumentClient treats class instances as maps of enumerable attributes.
    const attributes: Array<[string, unknown]> = []
    const document = value as Record<string, unknown>
    for (const key in document) {
        attributes.push([key, snapshotDynamoValue(document[key])])
    }
    return Object.fromEntries(attributes)
}
