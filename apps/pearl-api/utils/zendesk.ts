import {
  ZENDESK_CONFIG,
  ZENDESK_DESCRIPTION_MAX_CHARS,
  ZENDESK_SUBJECT_MAX_CHARS,
} from '../constants';

export const getZendeskRequestHeaders = (contentType: string = 'application/json') => {
  if (!ZENDESK_CONFIG.API_EMAIL || !ZENDESK_CONFIG.API_TOKEN) {
    throw new Error('Zendesk API credentials are not set');
  }

  const auth = Buffer.from(
    `${ZENDESK_CONFIG.API_EMAIL}/token:${ZENDESK_CONFIG.API_TOKEN}`,
  ).toString('base64');

  const headers = new Headers();
  headers.set('Content-Type', contentType);
  headers.set('Authorization', `Basic ${auth}`);
  headers.set('Accept', 'application/json');
  return headers;
};

/**
 * Every ticket's tags, set here and never taken from the caller: PSA routes on tags, so a caller
 * able to set them could steer its own ticket.
 */
export const TICKET_TAGS = ['pearl', 'support', 'pearl-api'] as const;

type GenerateZendeskTicketInfoParams = {
  email?: string;
  subject: string;
  description: string;
  uploadTokens?: string[];
};

export const generateZendeskTicketInfo = ({
  email,
  subject,
  description,
  uploadTokens,
}: GenerateZendeskTicketInfoParams) => {
  return {
    ticket: {
      subject,
      comment: {
        body: description,
        uploads: uploadTokens || [],
      },
      requester: {
        email,
        name: email ? email.split('@')[0] : undefined,
      },
      priority: 'normal',
      tags: [...TICKET_TAGS],
    },
  };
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
