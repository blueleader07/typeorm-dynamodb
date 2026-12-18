/** A DynamoDB condition. Placeholder values use their persisted representation. */
export interface WriteCondition {
    expression: string
    names?: Record<string, string>
    values?: Record<string, unknown>
    returnValuesOnConditionCheckFailure?: 'ALL_OLD' | 'NONE'
}

export interface ConditionalWriteOptions {
    condition?: WriteCondition
}
