import 'i18next';
import type { ReferenceResources } from './resources.ts';

declare module 'i18next' {
  interface CustomTypeOptions {
    defaultNS: 'translation';
    resources: ReferenceResources;
    interpolationPrefix: '{';
    interpolationSuffix: '}';
  }
}
