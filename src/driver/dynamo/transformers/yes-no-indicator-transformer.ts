import { ValueTransformer } from 'typeorm'
export class YesNoIndicatorTransformer implements ValueTransformer {
    from (value: string | boolean): boolean {
        return value === 'Y' || value === true
    }

    to (value: boolean | 'Y' | 'N'): string {
        return value === true || value === 'Y' ? 'Y' : 'N'
    }
}
