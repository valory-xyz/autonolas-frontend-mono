import type { NextApiRequest, NextApiResponse } from 'next';

import { ZENDESK_BASE_URL } from '../../../constants';
import type { CreateTicketResponse, ZendeskCreateRequestResponse } from '../../../types';
import {
  generateZendeskRequestInfo,
  getTicketFieldError,
  getZendeskRequestHeaders,
  getZendeskRequestId,
  setCorsHeaders,
} from '../../../utils';

// Zendesk's end-user Requests API. An anonymous request waits for the sender to confirm their
// email before it becomes a ticket.
const API_URL = `${ZENDESK_BASE_URL}/api/v2/requests.json`;

type RequestBody = {
  email: unknown;
  subject: unknown;
  description: unknown;
  uploadTokens?: unknown;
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
    // Any other field, such as `tags`, is ignored: the requester cannot set ticket metadata.
    const { email, subject, description, uploadTokens } = req.body as RequestBody;

    if (!email || !subject || !description) {
      return res
        .status(400)
        .json({ error: 'Bad request', message: 'One or more of the required fields is missing' });
    }

    if (typeof email !== 'string') {
      return res.status(400).json({ error: 'Bad request', message: 'Email must be text' });
    }

    const fieldError = getTicketFieldError(subject, description);
    if (fieldError) {
      return res.status(400).json({ error: 'Bad request', message: fieldError });
    }

    const response = await fetch(API_URL, {
      method: 'POST',
      headers: getZendeskRequestHeaders(),
      body: JSON.stringify(
        generateZendeskRequestInfo({
          email,
          subject: subject as string,
          description: description as string,
          uploadTokens,
        }),
      ),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => 'No response text');
      console.error('Zendesk API error:', {
        status: response.status,
        statusText: response.statusText,
        body: errorText,
      });

      return res.status(response.status).json({ error: 'Failed to create ticket' });
    }

    const data = (await response.json().catch(() => null)) as ZendeskCreateRequestResponse | null;
    const id = getZendeskRequestId(data);
    if (id === null) {
      // Log only the shape: the body holds the requester's email address.
      console.error(
        'Zendesk accepted the request but returned no id. Keys:',
        Object.keys(data ?? {}),
      );
      return res.status(502).json({ error: 'Failed to create ticket' });
    }

    const body: CreateTicketResponse = { ticket: { id } };
    return res.status(200).json(body);
  } catch (error) {
    console.error('Error creating ticket:', error);
    return res.status(500).json({
      error: 'Ticket creation failed',
      message: error instanceof Error ? error.message : 'An unknown error occurred',
    });
  }
}
