/**
 * Checker Lambda
 * --------------
 * Triggered by EventBridge on a schedule (default: every hour).
 * Scans the DynamoDB table for all registered URLs, fires an HTTP HEAD
 * request against each one, records the result, and publishes an SNS
 * alert for any link that is newly broken.
 */

import {
  DynamoDBClient,
  ScanCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { SNSClient, PublishCommand } from '@aws-sdk/client-sns';

const db  = new DynamoDBClient({});
const sns = new SNSClient({});

const TABLE_NAME      = process.env.TABLE_NAME!;
const ALERT_TOPIC_ARN = process.env.ALERT_TOPIC_ARN!;

interface UrlRecord {
  url:          string;
  label:        string;
  was_broken:   boolean;
}

interface CheckResult {
  url:             string;
  status_code:     number;
  is_broken:       boolean;
  response_time_ms: number;
  error?:          string;
}

async function checkUrl(url: string): Promise<CheckResult> {
  const start = Date.now();
  try {
    const res = await fetch(url, {
      method:  'HEAD',
      headers: { 'User-Agent': 'doc-link-monitor/1.0' },
      signal:  AbortSignal.timeout(10_000),
      redirect: 'follow',
    });
    return {
      url,
      status_code:      res.status,
      is_broken:        res.status >= 400,
      response_time_ms: Date.now() - start,
    };
  } catch (err) {
    return {
      url,
      status_code:      0,
      is_broken:        true,
      response_time_ms: Date.now() - start,
      error:            err instanceof Error ? err.message : String(err),
    };
  }
}

async function saveResult(result: CheckResult): Promise<void> {
  const now = new Date().toISOString();
  await db.send(new UpdateItemCommand({
    TableName: TABLE_NAME,
    Key: { url: { S: result.url } },
    UpdateExpression: `
      SET status_code     = :sc,
          is_broken       = :ib,
          response_time_ms = :rt,
          last_checked    = :lc
      ${result.error ? ', check_error = :err' : 'REMOVE check_error'}
    `,
    ExpressionAttributeValues: {
      ':sc':  { N: String(result.status_code) },
      ':ib':  { S: result.is_broken ? 'true' : 'false' },
      ':rt':  { N: String(result.response_time_ms) },
      ':lc':  { S: now },
      ...(result.error ? { ':err': { S: result.error } } : {}),
    },
  }));
}

async function sendAlert(url: string, label: string, result: CheckResult): Promise<void> {
  const message = [
    `🔴 Broken link detected`,
    ``,
    `Label:        ${label}`,
    `URL:          ${url}`,
    `Status code:  ${result.status_code || 'connection failed'}`,
    `Error:        ${result.error ?? 'n/a'}`,
    `Detected at:  ${new Date().toISOString()}`,
    ``,
    `Log in to the AWS Console or call GET /results/broken to see all broken links.`,
  ].join('\n');

  await sns.send(new PublishCommand({
    TopicArn: ALERT_TOPIC_ARN,
    Subject:  `[doc-link-monitor] Broken link: ${label}`,
    Message:  message,
  }));
}

export async function handler(): Promise<{ checked: number; broken: number }> {
  // 1. Fetch all registered URLs from DynamoDB
  const scan = await db.send(new ScanCommand({
    TableName:            TABLE_NAME,
    ProjectionExpression: '#u, label, is_broken',
    ExpressionAttributeNames: { '#u': 'url' },
  }));

  const records: UrlRecord[] = (scan.Items ?? []).map(item => ({
    url:        item.url?.S        ?? '',
    label:      item.label?.S      ?? item.url?.S ?? '',
    was_broken: item.is_broken?.S  === 'true',
  })).filter(r => r.url);

  if (records.length === 0) {
    console.log('No URLs registered — nothing to check.');
    return { checked: 0, broken: 0 };
  }

  console.log(`Checking ${records.length} URL(s)...`);

  // 2. Check all URLs concurrently (capped at 20 at a time)
  const CONCURRENCY = 20;
  const results: CheckResult[] = [];

  for (let i = 0; i < records.length; i += CONCURRENCY) {
    const batch = records.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(batch.map(r => checkUrl(r.url)));
    results.push(...batchResults);
  }

  // 3. Persist results and alert on newly broken links
  await Promise.all(results.map(async result => {
    await saveResult(result);

    const record = records.find(r => r.url === result.url)!;
    const newlyBroken = result.is_broken && !record.was_broken;

    if (newlyBroken) {
      console.warn(`BROKEN: ${result.url} (${result.status_code})`);
      await sendAlert(result.url, record.label, result);
    } else {
      console.log(`OK [${result.status_code}] ${result.url} — ${result.response_time_ms}ms`);
    }
  }));

  const brokenCount = results.filter(r => r.is_broken).length;
  console.log(`Done. ${results.length} checked, ${brokenCount} broken.`);

  return { checked: results.length, broken: brokenCount };
}
