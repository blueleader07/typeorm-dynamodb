import { ValueTransformer } from 'typeorm'
export class YesNoIndicatorTransformer implements ValueTransformer {
    from (value: string | boolean): boolean {
        return value === 'Y' || value === true
    }

    to (value: boolean): string {
        return value === true ? 'Y' : 'N'
    }
}
