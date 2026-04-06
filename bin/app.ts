#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { DocLinkMonitorStack } from '../lib/stack';

const app = new cdk.App();

new DocLinkMonitorStack(app, 'DocLinkMonitorStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region:  process.env.CDK_DEFAULT_REGION ?? 'eu-west-1',
  },
  description: 'Serverless documentation link health monitor',
});
