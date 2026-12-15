import { ZENDESK_DESCRIPTION_MAX_CHARS, ZENDESK_SUBJECT_MAX_CHARS } from '../constants';
import type { ZendeskCreateRequestResponse } from '../types';

/**
 * Headers for Zendesk's end-user endpoints. There is deliberately no `Authorization` header:
 * requests and uploads go to Zendesk as anonymous end-user calls, so Zendesk holds each request
 * until the sender confirms their email address.
 */
export const getZendeskRequestHeaders = (contentType: string = 'application/json') => {
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('Accept', 'application/json');
  return headers;
};

type GenerateZendeskRequestInfoParams = {
  email: string;
  subject: string;
  description: string;
  uploadTokens?: unknown;
};

/** The body of an anonymous `POST /api/v2/requests`. Zendesk requires `requester.name`. */
export const generateZendeskRequestInfo = ({
  email,
  subject,
  description,
  uploadTokens,
}: GenerateZendeskRequestInfoParams) => {
  const uploads = Array.isArray(uploadTokens)
    ? uploadTokens.filter((token): token is string => typeof token === 'string')
    : [];

  return {
    request: {
      requester: {
        name: email.split('@')[0] || email,
        email,
      },
      subject,
      comment: {
        body: description,
        uploads,
      },
    },
  };
};

/** The id to show the user, from either shape Zendesk answers with, or null when there is none. */
export const getZendeskRequestId = (data: ZendeskCreateRequestResponse | null): number | null => {
  const id = data?.request?.id ?? data?.suspended_ticket?.id;
  return typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : null;
};

export const isValidFileType = (contentType: string, fileName: string): boolean => {
  const isImage = contentType.startsWith('image/');
  const isVideo = contentType.startsWith('video/');
  const isZip =
    contentType === 'application/zip' ||
    contentType === 'application/x-zip-compressed' ||
    fileName.toLowerCase().endsWith('.zip');

  return isImage || isVideo || isZip;
};

export const isValidFileName = (fileName: string): boolean => {
  if (typeof fileName !== 'string') return false;
  if (fileName.length === 0 || fileName.length > 255) return false;

  // Disallow path separators, leading/trailing space or dot, and starting with a dot
  if (
    fileName.includes('/') ||
    fileName.includes('\\') ||
    /^[ .]/.test(fileName) ||
    /[ .]$/.test(fileName)
  ) {
    return false;
  }

  // Allowlist of safe characters
  if (!/^[A-Za-z0-9][A-Za-z0-9 _.()\-!~*]*$/.test(fileName)) return false;

  return true;
};

export const getTicketFieldError = (subject: unknown, description: unknown): string | null => {
  if (typeof subject !== 'string' || typeof description !== 'string') {
    return 'Subject and description must be text';
  }
  if (subject.length > ZENDESK_SUBJECT_MAX_CHARS) {
    return `Subject must be ${ZENDESK_SUBJECT_MAX_CHARS.toLocaleString('en-US')} characters or fewer`;
  }
  if (description.length > ZENDESK_DESCRIPTION_MAX_CHARS) {
    return `Description must be ${ZENDESK_DESCRIPTION_MAX_CHARS.toLocaleString('en-US')} characters or fewer`;
  }
  return null;
};
