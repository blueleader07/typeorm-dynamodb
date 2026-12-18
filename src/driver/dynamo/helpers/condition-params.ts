import { TypeORMError } from 'typeorm'
import { WriteCondition } from '../models/WriteCondition'

export const conditionParams = (condition: WriteCondition) => {
    if (!condition?.expression?.trim()) throw new TypeORMError('A condition expression is required.')
    return {
        ConditionExpression: condition.expression,
        ...(condition.names && Object.keys(condition.names).length ? { ExpressionAttributeNames: condition.names } : {}),
        ...(condition.values && Object.keys(condition.values).length ? { ExpressionAttributeValues: condition.values } : {}),
        ...(condition.returnValuesOnConditionCheckFailure
            ? { ReturnValuesOnConditionCheckFailure: condition.returnValuesOnConditionCheckFailure }
            : {})
    }
}
