/**
 * API Lambda
 * ----------
 * Handles all REST API requests via API Gateway proxy integration.
 *
 * Routes:
 *   POST   /urls              Register a URL to monitor
 *   GET    /urls              List all URLs with their latest status
 *   GET    /urls/{urlId}      Get a single URL's details (urlId = base64url-encoded URL)
 *   DELETE /urls/{urlId}      Remove a URL from monitoring
 *   GET    /results/broken    List all currently broken URLs
 *   POST   /results/check     Trigger an immediate check (invokes checker inline)
 */

import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  DynamoDBClient,
  PutItemCommand,
  GetItemCommand,
  DeleteItemCommand,
  ScanCommand,
  QueryCommand,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { handler as runChecker } from './checker';

const db         = new DynamoDBClient({});
const TABLE_NAME = process.env.TABLE_NAME!;

// ── Helpers ──────────────────────────────────────────────────────────────────

function ok(body: unknown, statusCode = 200): APIGatewayProxyResult {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    body: JSON.stringify(body),
  };
}

function err(message: string, statusCode = 400): APIGatewayProxyResult {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    body: JSON.stringify({ error: message }),
  };
}

function encodeId(url: string): string {
  return Buffer.from(url).toString('base64url');
}

function decodeId(id: string): string {
  return Buffer.from(id, 'base64url').toString('utf-8');
}

function isValidUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

// ── Route handlers ────────────────────────────────────────────────────────────

async function registerUrl(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const body = JSON.parse(event.body ?? '{}') as { url?: string; label?: string };
  const { url, label } = body;

  if (!url)            return err('url is required');
  if (!isValidUrl(url)) return err('url must be a valid http/https URL');

  const now = new Date().toISOString();

  await db.send(new PutItemCommand({
    TableName: TABLE_NAME,
    Item: marshall({
      url,
      label:        label?.trim() || url,
      is_broken:    'unknown',
      status_code:  0,
      added_at:     now,
      last_checked: null,
    }),
    ConditionExpression: 'attribute_not_exists(#u)',
    ExpressionAttributeNames: { '#u': 'url' },
  }).catch(() => db.send(new PutItemCommand({
    // If already exists, just upsert label without resetting status
    TableName: TABLE_NAME,
    Item: marshall({
      url,
      label:     label?.trim() || url,
      is_broken: 'unknown',
      status_code: 0,
      added_at:  now,
      last_checked: null,
    }),
  }))));

  return ok({ registered: true, id: encodeId(url), url, label: label?.trim() || url }, 201);
}

async function listUrls(): Promise<APIGatewayProxyResult> {
  const scan = await db.send(new ScanCommand({ TableName: TABLE_NAME }));
  const items = (scan.Items ?? []).map(item => {
    const rec = unmarshall(item);
    return { ...rec, id: encodeId(rec.url) };
  });
  items.sort((a, b) => (a.label ?? '').localeCompare(b.label ?? ''));
  return ok(items);
}

async function getUrl(urlId: string): Promise<APIGatewayProxyResult> {
  const url = decodeId(urlId);
  const res = await db.send(new GetItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ url }),
  }));
  if (!res.Item) return err('URL not found', 404);
  const rec = unmarshall(res.Item);
  return ok({ ...rec, id: encodeId(rec.url) });
}

async function deleteUrl(urlId: string): Promise<APIGatewayProxyResult> {
  const url = decodeId(urlId);
  await db.send(new DeleteItemCommand({
    TableName: TABLE_NAME,
    Key: marshall({ url }),
  }));
  return ok({ deleted: true, url });
}

async function getBrokenLinks(): Promise<APIGatewayProxyResult> {
  const result = await db.send(new QueryCommand({
    TableName: TABLE_NAME,
    IndexName: 'broken-index',
    KeyConditionExpression: 'is_broken = :ib',
    ExpressionAttributeValues: marshall({ ':ib': 'true' }),
  }));
  const items = (result.Items ?? []).map(item => {
    const rec = unmarshall(item);
    return { ...rec, id: encodeId(rec.url) };
  });
  return ok({ broken_count: items.length, items });
}

async function triggerCheck(): Promise<APIGatewayProxyResult> {
  const result = await runChecker();
  return ok({ triggered: true, ...result });
}

// ── Router ────────────────────────────────────────────────────────────────────

export async function handler(event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> {
  const method = event.httpMethod;
  const path   = event.resource;
  const urlId  = event.pathParameters?.urlId;

  console.log(`${method} ${path}`, { urlId });

  try {
    if (method === 'POST'   && path === '/urls')              return await registerUrl(event);
    if (method === 'GET'    && path === '/urls')              return await listUrls();
    if (method === 'GET'    && path === '/urls/{urlId}')      return await getUrl(urlId!);
    if (method === 'DELETE' && path === '/urls/{urlId}')      return await deleteUrl(urlId!);
    if (method === 'GET'    && path === '/results/broken')    return await getBrokenLinks();
    if (method === 'POST'   && path === '/results/check')     return await triggerCheck();

    return err('Not found', 404);
  } catch (e) {
    console.error('Unhandled error:', e);
    return err('Internal server error', 500);
  }
}
