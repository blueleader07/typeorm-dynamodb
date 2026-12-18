import { IfNotExists } from './IfNotExists'
import { WriteCondition } from './WriteCondition'

const documentPath = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\[\d+\])*(?:\.[a-zA-Z_][a-zA-Z0-9_]*(?:\[\d+\])*)*$/
const pathSegment = /^([^[\]]+)((?:\[\d+\])*)$/

export const parseRemovePath = (path: string) => path.split('.').map(segment => {
    const match = pathSegment.exec(segment)
    if (!match || !match[1].trim()) throw new Error('Invalid REMOVE attribute path: ' + path)
    return { attribute: match[1], indexes: match[2] }
})

export enum UpdateExpressionType {
    ADD = 'ADD',
    DELETE = 'DELETE',
    REMOVE = 'REMOVE',
    SET = 'SET',
}

/**
 * Optional ConditionExpression applied to an update. Reference attributes as `#name`
 * and values as `:name`; `names` and `values` must not reuse the update's own placeholders.
 */
export { WriteCondition as UpdateCondition } from './WriteCondition'

export class UpdateExpressionOptions {
    addValues?: any
    setValues?: any
    remove?: readonly string[]
    where: any
    condition?: WriteCondition

    static toAttributeNames (options: UpdateExpressionOptions) {
        return this.build(options).ExpressionAttributeNames
    }

    static toExpressionAttributeValues (options: UpdateExpressionOptions) {
        return this.build(options).ExpressionAttributeValues
    }

    static toUpdateExpression (options: UpdateExpressionOptions) {
        return this.build(options).UpdateExpression
    }

    static _toUpdateExpression (values: any, type: UpdateExpressionType) {
        switch (type) {
        case UpdateExpressionType.SET:
            return this.toUpdateExpression({ where: undefined, setValues: values })
        case UpdateExpressionType.ADD:
            return this.toUpdateExpression({ where: undefined, addValues: values })
        default:
            throw new Error(`update type is not supported yet: ${type}`)
        }
    }

    static build (options: UpdateExpressionOptions) {
        const names: Record<string, string> = {}
        const values: Record<string, unknown> = {}
        const set: string[] = []
        const add: string[] = []
        const remove: string[] = []
        const paths = new Set<string>()
        const aliases = new Map<string, string>()
        const alias = (attribute: string) => {
            const existing = aliases.get(attribute)
            if (existing !== undefined) return existing
            const prefix = attribute.replace(/[^a-zA-Z0-9_]/g, '_') || 'attribute'
            let token = prefix
            for (let suffix = 2; `#${token}` in names; suffix++) token = `${prefix}_${suffix}`
            const name = `#${token}`
            names[name] = attribute
            aliases.set(attribute, name)
            return name
        }
        const removePath = (attribute: string) => parseRemovePath(attribute)
            .map(({ attribute, indexes }) => alias(attribute) + indexes.replace(/\[0+(?=\d)/g, '['))
            .join('.')

        for (const [entries, action] of [
            [Object.entries(options.setValues || {}), UpdateExpressionType.SET],
            [Object.entries(options.addValues || {}), UpdateExpressionType.ADD]
        ] as const) {
            for (const [attribute, value] of entries) {
                const name = value === undefined && documentPath.test(attribute) ? removePath(attribute) : alias(attribute)
                if (paths.has(name)) throw new Error(`Attribute '${attribute}' appears in both SET and ADD.`)
                paths.add(name)

                if (value === undefined) {
                    remove.push(name)
                    continue
                }

                const placeholder = `:${name.slice(1)}`
                if (value instanceof IfNotExists) {
                    if (action !== UpdateExpressionType.SET) throw new Error('ifNotExists can only be used in setValues.')
                    values[placeholder] = value.fallback
                    set.push(`${name} = if_not_exists(${name}, ${placeholder})`)
                } else {
                    values[placeholder] = value
                    if (action === UpdateExpressionType.SET) set.push(`${name} = ${placeholder}`)
                    else add.push(`${name} ${placeholder}`)
                }
            }
        }

        for (const attribute of options.remove ?? []) {
            const path = removePath(attribute)
            if (paths.has(path)) throw new Error(`Attribute '${attribute}' appears in more than one update action.`)
            paths.add(path)
            remove.push(path)
        }

        const clauses: string[] = []
        if (set.length) clauses.push(`SET ${set.join(', ')}`)
        if (remove.length) clauses.push(`REMOVE ${remove.join(', ')}`)
        if (add.length) clauses.push(`ADD ${add.join(', ')}`)
        return {
            UpdateExpression: clauses.join(' '),
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values
        }
    }
}
