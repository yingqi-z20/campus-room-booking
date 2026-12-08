import type { SwaggerTransformObject } from '@fastify/swagger';
import {
  AttachmentUploadBody,
  CsvUploadBody,
  PhotoMediaType,
  PhotoUploadBody,
} from '@rooms/shared/contracts';
import type { FastifyContextConfig, FastifySchema } from 'fastify';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { CSRF_METHODS } from './security.ts';

export const MAX_UPLOAD_FIELDS = 10;

/** Describe streamed files to Swagger without installing a JSON validator or serializer on them. */
function fileSchema(fields: FastifySchema): FastifyContextConfig {
  return {
    swaggerTransform(input) {
      return jsonSchemaTransform({ ...input, schema: { ...input.schema, ...fields } });
    },
  };
}

function upload(
  form: typeof CsvUploadBody | typeof PhotoUploadBody | typeof AttachmentUploadBody,
  contentType?: string,
) {
  return fileSchema({
    consumes: ['multipart/form-data'],
    body: form.meta({
      description:
        'Send one file. The server also accepts a custom name for the file part. ' +
        `Up to ${MAX_UPLOAD_FIELDS} additional text fields are accepted and ignored.`,
      maxProperties: 1 + MAX_UPLOAD_FIELDS,
      ...(contentType && { 'x-file-content-type': contentType }),
    }),
  });
}

export const csvUpload = upload(CsvUploadBody);
export const photoUpload = upload(PhotoUploadBody, PhotoMediaType.options.join(', '));
export const attachmentUpload = upload(AttachmentUploadBody);

/** Add transport details to the published document after Fastify generates its operations. */
export function describeOperations(
  document: Parameters<SwaggerTransformObject>[0],
  sessionPath: string,
) {
  if ('swaggerObject' in document) return document.swaggerObject;
  const spec = document.openapiObject;
  for (const path of Object.values(spec.paths ?? {})) {
    for (const method of CSRF_METHODS) {
      const operation = path?.[method];
      if (!operation) continue;
      const security = operation.security ?? spec.security ?? [];
      if (security.some((requirement) => 'session' in requirement)) {
        (operation.parameters ??= []).push({
          in: 'header',
          name: 'X-CSRF-Token',
          required: security.every((requirement) => 'session' in requirement),
          description: `When signed in, send the csrfToken from GET ${sessionPath}.`,
          schema: { type: 'string' },
        });
      }
      // @fastify/swagger emits the body schema but drops media-level multipart encoding.
      const body = operation.requestBody;
      const media = body && 'content' in body ? body.content['multipart/form-data'] : undefined;
      const schema = media?.schema;
      if (!media || !schema || !('x-file-content-type' in schema)) continue;
      const contentType = schema['x-file-content-type'];
      if (typeof contentType === 'string' && 'properties' in schema) {
        media.encoding = Object.fromEntries(
          Object.keys(schema.properties ?? {}).map((field) => [field, { contentType }]),
        );
      }
      delete schema['x-file-content-type'];
    }
  }
  return spec;
}

export function fileDownload(
  contentType: 'text/csv' | 'image/svg+xml' | 'image/webp' | 'application/octet-stream',
) {
  const text = contentType === 'text/csv' || contentType === 'image/svg+xml';
  return fileSchema({
    produces: [contentType],
    response: {
      200: text ? z.string() : z.file(),
    },
  });
}
