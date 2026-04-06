import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb   from 'aws-cdk-lib/aws-dynamodb';
import * as lambda     from 'aws-cdk-lib/aws-lambda';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as events     from 'aws-cdk-lib/aws-events';
import * as targets    from 'aws-cdk-lib/aws-events-targets';
import * as sns        from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as logs       from 'aws-cdk-lib/aws-logs';

export class DocLinkMonitorStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ── DynamoDB table ────────────────────────────────────────────────────────
    // Stores all registered URLs and their latest health check results.
    // PK: url (the full URL string)
    const table = new dynamodb.Table(this, 'UrlsTable', {
      tableName:    'doc-link-monitor-urls',
      partitionKey: { name: 'url', type: dynamodb.AttributeType.STRING },
      billingMode:  dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // safe for demo — change for prod
      pointInTimeRecovery: true,
    });

    // GSI so we can query all broken links efficiently
    table.addGlobalSecondaryIndex({
      indexName:            'broken-index',
      partitionKey:         { name: 'is_broken', type: dynamodb.AttributeType.STRING },
      sortKey:              { name: 'last_checked', type: dynamodb.AttributeType.STRING },
      projectionType:       dynamodb.ProjectionType.ALL,
    });

    // ── SNS topic for broken-link alerts ─────────────────────────────────────
    const alertTopic = new sns.Topic(this, 'AlertTopic', {
      topicName:   'doc-link-monitor-alerts',
      displayName: 'Doc Link Monitor — broken link alerts',
    });

    // Subscribe an email address via environment variable if provided
    const alertEmail = this.node.tryGetContext('alertEmail') as string | undefined;
    if (alertEmail) {
      alertTopic.addSubscription(new subscriptions.EmailSubscription(alertEmail));
    }

    // ── Shared Lambda config ──────────────────────────────────────────────────
    const lambdaEnv: Record<string, string> = {
      TABLE_NAME:       table.tableName,
      ALERT_TOPIC_ARN:  alertTopic.topicArn,
      NODE_OPTIONS:     '--enable-source-maps',
    };

    const bundling: lambdaNode.BundlingOptions = {
      minify:          true,
      sourceMap:       true,
      target:          'es2020',
      externalModules: ['@aws-sdk/*'],
    };

    // ── Checker Lambda ────────────────────────────────────────────────────────
    // Scans the table for all registered URLs, checks each one, updates results,
    // and publishes to SNS for any that are newly broken.
    const checkerFn = new lambdaNode.NodejsFunction(this, 'CheckerFunction', {
      functionName: 'doc-link-monitor-checker',
      runtime:      lambda.Runtime.NODEJS_20_X,
      entry:        path.join(__dirname, '../lambda/checker.ts'),
      handler:      'handler',
      timeout:      cdk.Duration.minutes(5),
      memorySize:   512,
      environment:  lambdaEnv,
      bundling,
      logRetention: logs.RetentionDays.TWO_WEEKS,
    });

    table.grantReadWriteData(checkerFn);
    alertTopic.grantPublish(checkerFn);

    // ── API Lambda ────────────────────────────────────────────────────────────
    // Handles all REST API requests — registering URLs, listing results, etc.
    const apiFn = new lambdaNode.NodejsFunction(this, 'ApiFunction', {
      functionName: 'doc-link-monitor-api',
      runtime:      lambda.Runtime.NODEJS_20_X,
      entry:        path.join(__dirname, '../lambda/api.ts'),
      handler:      'handler',
      timeout:      cdk.Duration.seconds(30),
      memorySize:   256,
      environment:  lambdaEnv,
      bundling,
      logRetention: logs.RetentionDays.TWO_WEEKS,
    });

    table.grantReadWriteData(apiFn);

    // ── API Gateway ───────────────────────────────────────────────────────────
    const api = new apigateway.RestApi(this, 'Api', {
      restApiName: 'doc-link-monitor',
      description: 'Documentation link health monitor API',
      deployOptions: {
        stageName:     'v1',
        loggingLevel:  apigateway.MethodLoggingLevel.INFO,
        metricsEnabled: true,
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: apigateway.Cors.ALL_METHODS,
      },
    });

    const lambdaIntegration = new apigateway.LambdaIntegration(apiFn);

    // POST   /urls          — register a URL
    // GET    /urls          — list all URLs with latest status
    // DELETE /urls/{urlId}  — remove a URL (urlId is base64-encoded URL)
    const urls = api.root.addResource('urls');
    urls.addMethod('POST',   lambdaIntegration);
    urls.addMethod('GET',    lambdaIntegration);

    const urlItem = urls.addResource('{urlId}');
    urlItem.addMethod('DELETE', lambdaIntegration);
    urlItem.addMethod('GET',    lambdaIntegration);

    // GET /results/broken   — all currently broken links
    // POST /results/check   — trigger an immediate check of all URLs
    const results = api.root.addResource('results');
    const broken  = results.addResource('broken');
    broken.addMethod('GET', lambdaIntegration);

    const check = results.addResource('check');
    check.addMethod('POST', lambdaIntegration);

    // ── EventBridge rule — run checker every hour ─────────────────────────────
    new events.Rule(this, 'HourlyCheckRule', {
      ruleName:    'doc-link-monitor-hourly',
      description: 'Triggers the link checker Lambda every hour',
      schedule:    events.Schedule.rate(cdk.Duration.hours(1)),
      targets:     [new targets.LambdaFunction(checkerFn)],
    });

    // ── Outputs ───────────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'ApiUrl', {
      value:       api.url,
      description: 'Base URL for the doc-link-monitor REST API',
      exportName:  'DocLinkMonitorApiUrl',
    });

    new cdk.CfnOutput(this, 'TableName', {
      value:       table.tableName,
      description: 'DynamoDB table storing URL health records',
    });

    new cdk.CfnOutput(this, 'AlertTopicArn', {
      value:       alertTopic.topicArn,
      description: 'SNS topic ARN for broken-link alerts',
    });
  }
}
