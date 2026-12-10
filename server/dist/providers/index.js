export async function providerFor(account) {
    switch (account.provider) {
        case 'openwa':
            return (await import('./openwa.js')).openWaProvider;
        case 'cloud':
            return (await import('./cloud.js')).cloudProvider;
        case 'mock':
        default:
            return (await import('./mock.js')).mockProvider;
    }
}
