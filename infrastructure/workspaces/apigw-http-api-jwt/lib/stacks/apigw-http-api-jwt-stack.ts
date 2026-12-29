import * as cdk from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as authorizers from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { Environment } from '@common/parameters/environments';
import { EnvParams } from 'parameters/environments';

/** Props for {@link ApigwHttpApiJwtStack}. */
export interface ApigwHttpApiJwtStackProps extends cdk.StackProps {
    readonly project: string;
    readonly environment: Environment;
    readonly params: EnvParams;
}

/** Health check: no authorizer, returns a constant body. */
const HEALTH_CODE = `
import json

def handler(event, context):
    return {"statusCode": 200, "headers": {"content-type": "application/json"}, "body": json.dumps({"status": "ok"})}
`;

/**
 * Items API. With payload format 2.0 the verified JWT claims arrive in
 * event.requestContext.authorizer.jwt.claims: the function trusts them and never parses the token itself.
 */
const ITEMS_CODE = `
import base64
import json
import logging

logger = logging.getLogger()
logger.setLevel(logging.INFO)

def handler(event, context):
    claims = event["requestContext"]["authorizer"]["jwt"]["claims"]
    route = event["routeKey"]
    logger.info(json.dumps({"route": route, "sub": claims.get("sub"), "scope": claims.get("scope")}))
    if route == "POST /items":
        raw = event.get("body") or "{}"
        try:
            # HTTP API base64-encodes the body when the content type is not textual (for example a form post).
            if event.get("isBase64Encoded"):
                raw = base64.b64decode(raw).decode("utf-8")
            result = {"created": json.loads(raw), "owner": claims.get("sub")}
            status = 201
        except ValueError:
            result = {"message": "The request body must be valid JSON"}
            status = 400
    else:
        result = {"items": [{"id": "1", "name": "sample"}], "owner": claims.get("sub")}
        status = 200
    return {"statusCode": status, "headers": {"content-type": "application/json"}, "body": json.dumps(result)}
`;

/**
 * API Gateway HTTP API protected by a Cognito JWT authorizer.
 *
 * - Cognito user pool + public app client (no secret) for a browser SPA (authorization code + PKCE)
 * - Resource server with `items.read` / `items.write` scopes, checked per route by the JWT authorizer
 * - `GET /health` is the only public route; every other route gets the JWT authorizer by default
 * - Lambda proxy integrations (payload format 2.0), CORS, JSON access logs and stage throttling
 */
export class ApigwHttpApiJwtStack extends cdk.Stack {
    /** The HTTP API */
    public readonly httpApi: apigwv2.IHttpApi;
    /** The Cognito user pool that issues the tokens */
    public readonly userPool: cognito.IUserPool;

    /** Creates the stack. */
    constructor(scope: Construct, id: string, props: ApigwHttpApiJwtStackProps) {
        super(scope, id, props);
        const p = props.params.httpApiJwt;
        const prefix = `${props.project}-${props.environment}`;

        // ---------------------------------------------------------------- Cognito
        const userPool = new cognito.UserPool(this, 'UserPool', {
            userPoolName: `${prefix}-http-api-users`,
            // Users are created by an administrator in this sample; open sign-up is a product decision.
            selfSignUpEnabled: false,
            signInAliases: { email: true },
            autoVerify: { email: true },
            passwordPolicy: {
                minLength: 12,
                requireLowercase: true,
                requireUppercase: true,
                requireDigits: true,
                requireSymbols: true,
            },
            mfa: cognito.Mfa.OPTIONAL,
            mfaSecondFactor: { sms: false, otp: true },
            accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
            featurePlan: cognito.FeaturePlan.ESSENTIALS,
            deletionProtection: false,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        this.userPool = userPool;

        // Custom scopes live on a resource server; their full name is `<identifier>/<scope>`.
        const readScope = new cognito.ResourceServerScope({ scopeName: 'items.read', scopeDescription: 'Read items' });
        const writeScope = new cognito.ResourceServerScope({ scopeName: 'items.write', scopeDescription: 'Create items' });
        const resourceServer = userPool.addResourceServer('ItemsResourceServer', {
            identifier: 'items-api',
            userPoolResourceServerName: `${prefix}-items-api`,
            scopes: [readScope, writeScope],
        });
        const readScopeName = cognito.OAuthScope.resourceServer(resourceServer, readScope).scopeName;
        const writeScopeName = cognito.OAuthScope.resourceServer(resourceServer, writeScope).scopeName;

        // Public client for a SPA: code in a browser cannot keep a secret, so there is none.
        // Authorization code grant (Cognito supports PKCE for it); implicit grant is not enabled.
        const client = userPool.addClient('SpaClient', {
            userPoolClientName: `${prefix}-spa`,
            generateSecret: false,
            authFlows: { userSrp: true },
            oAuth: {
                flows: { authorizationCodeGrant: true },
                scopes: [
                    cognito.OAuthScope.OPENID,
                    cognito.OAuthScope.EMAIL,
                    cognito.OAuthScope.resourceServer(resourceServer, readScope),
                    cognito.OAuthScope.resourceServer(resourceServer, writeScope),
                ],
                callbackUrls: p.callbackUrls,
                logoutUrls: p.logoutUrls,
            },
            supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
            preventUserExistenceErrors: true,
            enableTokenRevocation: true,
            accessTokenValidity: cdk.Duration.minutes(p.accessTokenValidityMinutes),
            idTokenValidity: cdk.Duration.minutes(p.accessTokenValidityMinutes),
            refreshTokenValidity: cdk.Duration.days(p.refreshTokenValidityDays),
        });

        const domain = userPool.addDomain('Domain', {
            cognitoDomain: { domainPrefix: p.cognitoDomainPrefix },
        });

        // ---------------------------------------------------------------- Lambda
        const healthFn = this.createFunction('Health', `${prefix}-http-api-health`, HEALTH_CODE, p.logRetentionDays);
        const itemsFn = this.createFunction('Items', `${prefix}-http-api-items`, ITEMS_CODE, p.logRetentionDays);

        // ---------------------------------------------------------------- HTTP API
        const issuer = `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`;
        // Cognito access tokens carry `client_id`, not `aud`. API Gateway checks `client_id` against
        // jwtAudience when `aud` is absent, so the app client id is the audience for both token types.
        const jwtAuthorizer = new authorizers.HttpJwtAuthorizer('CognitoJwt', issuer, {
            authorizerName: 'cognito-jwt',
            jwtAudience: [client.userPoolClientId],
            identitySource: ['$request.header.Authorization'],
        });

        const api = new apigwv2.HttpApi(this, 'HttpApi', {
            apiName: `${prefix}-http-api-jwt`,
            description: 'HTTP API protected by a Cognito JWT authorizer',
            // Secure by default: any route added later is protected unless it opts out explicitly.
            defaultAuthorizer: jwtAuthorizer,
            corsPreflight: {
                allowOrigins: p.cors.allowOrigins,
                allowMethods: [apigwv2.CorsHttpMethod.GET, apigwv2.CorsHttpMethod.POST, apigwv2.CorsHttpMethod.OPTIONS],
                allowHeaders: ['authorization', 'content-type'],
                maxAge: cdk.Duration.seconds(p.cors.maxAgeSeconds),
            },
            // The default stage is created below so that it can have access logs and throttling.
            createDefaultStage: false,
        });
        this.httpApi = api;

        const payloadFormatVersion = apigwv2.PayloadFormatVersion.VERSION_2_0;
        api.addRoutes({
            path: '/health',
            methods: [apigwv2.HttpMethod.GET],
            integration: new integrations.HttpLambdaIntegration('HealthIntegration', healthFn, { payloadFormatVersion }),
            authorizer: new apigwv2.HttpNoneAuthorizer(),
        });
        api.addRoutes({
            path: '/items',
            methods: [apigwv2.HttpMethod.GET],
            integration: new integrations.HttpLambdaIntegration('ListItemsIntegration', itemsFn, { payloadFormatVersion }),
            authorizationScopes: [readScopeName],
        });
        api.addRoutes({
            path: '/items',
            methods: [apigwv2.HttpMethod.POST],
            integration: new integrations.HttpLambdaIntegration('CreateItemIntegration', itemsFn, { payloadFormatVersion }),
            authorizationScopes: [writeScopeName],
        });

        const accessLogGroup = new logs.LogGroup(this, 'AccessLogGroup', {
            logGroupName: `/aws/apigateway/${prefix}-http-api-jwt/access`,
            retention: p.logRetentionDays as logs.RetentionDays,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        const stage = new apigwv2.HttpStage(this, 'DefaultStage', {
            httpApi: api,
            stageName: '$default',
            autoDeploy: true,
            throttle: { rateLimit: p.throttle.rateLimit, burstLimit: p.throttle.burstLimit },
            accessLogSettings: {
                destination: new apigwv2.LogGroupLogDestination(accessLogGroup),
                format: apigw.AccessLogFormat.custom(JSON.stringify({
                    requestId: '$context.requestId',
                    ip: '$context.identity.sourceIp',
                    requestTime: '$context.requestTime',
                    routeKey: '$context.routeKey',
                    status: '$context.status',
                    responseLength: '$context.responseLength',
                    latencyMs: '$context.responseLatency',
                    integrationLatencyMs: '$context.integrationLatency',
                    integrationError: '$context.integrationErrorMessage',
                    authorizerError: '$context.authorizer.error',
                    sub: '$context.authorizer.claims.sub',
                })),
            },
        });

        // ---------------------------------------------------------------- Outputs
        new cdk.CfnOutput(this, 'ApiUrl', { value: stage.url });
        new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
        new cdk.CfnOutput(this, 'SpaClientId', { value: client.userPoolClientId });
        new cdk.CfnOutput(this, 'Issuer', { value: issuer });
        new cdk.CfnOutput(this, 'HostedUiBaseUrl', { value: domain.baseUrl() });
        new cdk.CfnOutput(this, 'ReadScope', { value: readScopeName });
        new cdk.CfnOutput(this, 'WriteScope', { value: writeScopeName });
    }

    /** A function with its own log group and a role that may write only to that log group. */
    private createFunction(id: string, functionName: string, code: string, retentionDays: number): lambda.IFunction {
        const logGroup = new logs.LogGroup(this, `${id}LogGroup`, {
            logGroupName: `/aws/lambda/${functionName}`,
            retention: retentionDays as logs.RetentionDays,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        const role = new iam.Role(this, `${id}Role`, {
            assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
            description: `Execution role of ${functionName}`,
        });
        logGroup.grants.write(role);
        return new lambda.Function(this, `${id}Function`, {
            functionName,
            runtime: lambda.Runtime.PYTHON_3_15,
            architecture: lambda.Architecture.ARM_64,
            handler: 'index.handler',
            code: lambda.Code.fromInline(code),
            memorySize: 128,
            timeout: cdk.Duration.seconds(5),
            role,
            logGroup,
            loggingFormat: lambda.LoggingFormat.JSON,
        });
    }
}
