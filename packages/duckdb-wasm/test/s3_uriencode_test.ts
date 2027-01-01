import { uriEncode } from '../src/utils';

export function testS3UriEncode(): void {
    describe('S3 uriEncode', () => {
        it('percent-encodes reserved ASCII characters', () => {
            expect(uriEncode('/category=Books/')).toEqual('/category%3DBooks/');
            expect(uriEncode('/?category=Books&title=Ducks Retreat/')).toEqual(
                '/%3Fcategory%3DBooks%26title%3DDucks%20Retreat/',
            );
            expect(uriEncode('/?category=Books&title=Ducks Retreat/', true)).toEqual(
                '%2F%3Fcategory%3DBooks%26title%3DDucks%20Retreat%2F',
            );
        });

        it('percent-encodes non-ASCII characters as UTF-8 bytes', () => {
            expect(uriEncode('/café/€ .parquet')).toEqual('/caf%C3%A9/%E2%82%AC%20.parquet');
            expect(uriEncode('/日本語.parquet')).toEqual('/%E6%97%A5%E6%9C%AC%E8%AA%9E.parquet');
        });
    });
}
