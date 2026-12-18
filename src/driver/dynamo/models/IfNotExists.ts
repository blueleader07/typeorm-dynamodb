export class IfNotExists<T> {
    constructor (readonly fallback: T) {
        if (fallback === undefined || fallback instanceof IfNotExists) {
            throw new TypeError('ifNotExists requires a fallback value.')
        }
    }
}

/** Initialize this SET attribute only when it is absent. */
export const ifNotExists = <T>(fallback: T): IfNotExists<T> => new IfNotExists(fallback)
