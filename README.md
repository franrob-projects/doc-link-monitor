# doc-link-monitor

> Serverless documentation link health monitor. Register URLs, check them on a schedule, get alerted when something breaks.

![AWS CDK](https://img.shields.io/badge/AWS_CDK-2.x-FF9900?style=flat-square&logo=amazon-aws)
![Lambda](https://img.shields.io/badge/Lambda-Node.js_20-FF9900?style=flat-square&logo=aws-lambda)
![DynamoDB](https://img.shields.io/badge/DynamoDB-on--demand-4053D6?style=flat-square&logo=amazon-dynamodb)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript)

---

## What it does

Documentation goes stale. External links break, pages move, APIs change. This runs on a schedule, checks every URL you've registered, and sends you an SNS alert the moment something goes down.

```
EventBridge (hourly)
        │
        ▼
  Checker Lambda
        │
        ├─▶ Scan DynamoDB for registered URLs
        ├─▶ HEAD request each URL (20 concurrent)
        ├─▶ Write result back to DynamoDB
        └─▶ SNS alert for any newly broken link

API Gateway
        │
        ├─▶ POST /urls            Register a URL
        ├─▶ GET  /urls            List all URLs + status
        ├─▶ GET  /results/broken  Show broken links
        └─▶ POST /results/check   Trigger immediate check
```

---

## AWS services used

| Service | Role |
|---|---|
| **Lambda** | Two functions — checker (runs checks) and api (handles REST requests) |
| **DynamoDB** | Stores registered URLs and their latest health status |
| **API Gateway** | REST API with proxy integration to the API Lambda |
| **EventBridge** | Scheduled rule that triggers the checker every hour |
| **SNS** | Publishes an alert when a link is newly broken |
| **CloudWatch Logs** | Automatic log retention (14 days) for both Lambda functions |
| **CDK** | Defines and deploys all of the above as infrastructure-as-code |

Everything is pay-per-use. At typical documentation team scale this runs for cents per month.

---

## Prerequisites

- [Node.js](https://nodejs.org) 18+
- [AWS CLI](https://aws.amazon.com/cli/) configured (`aws configure`)
- [AWS CDK](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html) v2

---

## Deploy

```bash
npm install

# First-time CDK bootstrap (once per account/region)
npx cdk bootstrap

# Deploy the stack
npx cdk deploy
```

To receive email alerts on broken links, pass your email address as CDK context:

```bash
npx cdk deploy -c alertEmail=you@example.com
```

You'll get a confirmation email from SNS — click the link to activate the subscription.

After deployment, CDK prints the API base URL:

```
Outputs:
DocLinkMonitorStack.ApiUrl = https://abc123.execute-api.eu-west-1.amazonaws.com/v1/
```

---

## Usage

All examples use `$API_URL` — set it to your deployed API URL.

```bash
export API_URL=https://abc123.execute-api.eu-west-1.amazonaws.com/v1
```

### Register a URL

```bash
curl -X POST $API_URL/urls \
  -H "Content-Type: application/json" \
  -d '{"url": "https://docs.example.com/api/auth", "label": "Auth API reference"}'
```

```json
{
  "registered": true,
  "id": "aHR0cHM6Ly9kb2NzLmV4YW1wbGUuY29tL2FwaS9hdXRo",
  "url": "https://docs.example.com/api/auth",
  "label": "Auth API reference"
}
```

### List all monitored URLs

```bash
curl $API_URL/urls
```

```json
[
  {
    "id": "aHR0cHM6Ly9kb2NzLmV4YW1wbGUuY29tL2FwaS9hdXRo",
    "url": "https://docs.example.com/api/auth",
    "label": "Auth API reference",
    "status_code": 200,
    "is_broken": "false",
    "response_time_ms": 142,
    "last_checked": "2026-04-06T10:00:03.221Z"
  }
]
```

### Get all broken links

```bash
curl $API_URL/results/broken
```

```json
{
  "broken_count": 1,
  "items": [
    {
      "url": "https://docs.example.com/api/deprecated",
      "label": "Legacy SDK docs",
      "status_code": 404,
      "is_broken": "true",
      "last_checked": "2026-04-06T10:00:04.891Z"
    }
  ]
}
```

### Trigger an immediate check

```bash
curl -X POST $API_URL/results/check
```

```json
{ "triggered": true, "checked": 12, "broken": 1 }
```

### Remove a URL

```bash
curl -X DELETE $API_URL/urls/<id>
```

---

## Data model

DynamoDB table: `doc-link-monitor-urls`

| Attribute | Type | Description |
|---|---|---|
| `url` | String (PK) | The full URL being monitored |
| `label` | String | Human-readable name |
| `is_broken` | String | `"true"` / `"false"` / `"unknown"` |
| `status_code` | Number | Last HTTP status code (0 = connection failed) |
| `response_time_ms` | Number | Last response time in milliseconds |
| `last_checked` | String | ISO 8601 timestamp of last check |
| `added_at` | String | ISO 8601 timestamp of registration |
| `check_error` | String | Error message if connection failed |

A GSI (`broken-index`) on `is_broken` + `last_checked` enables efficient queries for broken links without a full table scan.

---

## Teardown

```bash
npx cdk destroy
```

This removes the Lambda functions, DynamoDB table, API Gateway, EventBridge rule, and SNS topic. The DynamoDB table uses `RemovalPolicy.DESTROY` so all data is deleted — change this to `RETAIN` before deploying to production.

---

## Project structure

```
doc-link-monitor/
├── bin/
│   └── app.ts               CDK app entry point
├── lib/
│   └── stack.ts             CDK stack — all infrastructure defined here
├── lambda/
│   ├── checker.ts           Checks URLs, writes results, publishes alerts
│   └── api.ts               REST API handler (routes all API Gateway requests)
├── cdk.json                 CDK configuration
├── package.json
└── tsconfig.json
```
