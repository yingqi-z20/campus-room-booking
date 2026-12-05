import { loadIdpConfig } from './config.ts';
import { createIdp } from './server.ts';

const log = (msg: string, fields: Record<string, unknown> = {}) => {
  process.stdout.write(
    `${JSON.stringify({ time: new Date().toISOString(), component: 'dev-idp', msg, ...fields })}\n`,
  );
};

const config = loadIdpConfig();
const idp = createIdp(config, log);
const address = await idp.listen(config.port, config.host);
log('listening', {
  address: `${address.address}:${address.port}`,
  issuer: idp.issuer(),
  client: config.client.id,
  passphrase: config.passphrase !== null,
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    idp.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
