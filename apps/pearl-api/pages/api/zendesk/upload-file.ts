import type { NextApiRequest, NextApiResponse } from 'next';

import { ZENDESK_BASE_URL, ZENDESK_MAX_UPLOAD_BYTES } from '../../../constants';
import {
  getZendeskRequestHeaders,
  isValidFileName,
  isValidFileType,
  setCorsHeaders,
} from '../../../utils';

// Uploaded anonymously, like the request the token is attached to (see `getZendeskRequestHeaders`).
const API_URL = `${ZENDESK_BASE_URL}/api/v2/uploads.json`;

type RequestBody = {
  fileName: string;
  fileData: string;
  contentType: string;
};

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).end();
    return;
  }

  try {
    const { fileName, fileData, contentType } = req.body as RequestBody;

    if (!fileName || !fileData || !contentType) {
      return res
        .status(400)
        .json({ error: 'Bad request', message: 'One or more of the required fields is missing' });
    }

    if (
      typeof fileData !== 'string' ||
      !fileData.startsWith('data:') ||
      !fileData.includes('base64,')
    ) {
      return res
        .status(400)
        .json({ error: 'Bad request', message: 'fileData must be a base64-encoded data URL' });
    }

    if (!isValidFileName(fileName)) {
      return res.status(400).json({
        error: 'Bad request',
        message: 'File name contains invalid characters.',
      });
    }

    if (!isValidFileType(contentType, fileName)) {
      return res.status(400).json({
        error: 'Bad request',
        message: `File type '${contentType}' is not allowed.`,
      });
    }

    const fileBuffer = Buffer.from(fileData.split(',')[1], 'base64');
    if (fileBuffer.length > ZENDESK_MAX_UPLOAD_BYTES) {
      return res.status(413).json({
        error: 'File too large',
        message: `Maximum allowed size is ${Math.floor(
          ZENDESK_MAX_UPLOAD_BYTES / (1024 * 1024),
        )}MB`,
      });
    }

    const headers = getZendeskRequestHeaders(contentType);
    const uploadUrl = `${API_URL}?filename=${encodeURIComponent(fileName)}`;
    const response = await fetch(uploadUrl, {
      method: 'POST',
      headers,
      body: fileBuffer as unknown as BodyInit,
    });

    if (!response.ok) {
      return res.status(response.status).json({ error: 'Failed to upload file' });
    }

    const data = await response.json();
    return res.status(200).json(data);
  } catch (error) {
    console.error('Error uploading file:', error);
    return res.status(500).json({
      error: 'File upload failed',
      message: error instanceof Error ? error.message : 'An unknown error occurred',
    });
  }
}

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '4.5mb',
    },
  },
};
