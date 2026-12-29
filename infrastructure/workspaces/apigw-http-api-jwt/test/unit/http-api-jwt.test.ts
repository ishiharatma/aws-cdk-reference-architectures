import { Match, Template } from 'aws-cdk-lib/assertions';
import { buildStack, testParams } from 'test/helpers';

describe('ApigwHttpApiJwtStack', () => {
    const template = Template.fromStack(buildStack());

    describe('Cognito', () => {
        test('the SPA client is public (no secret), code grant only, SRP + refresh token', () => {
            template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
                GenerateSecret: false,
                AllowedOAuthFlows: ['code'],
                AllowedOAuthFlowsUserPoolClient: true,
                ExplicitAuthFlows: ['ALLOW_USER_SRP_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'],
                PreventUserExistenceErrors: 'ENABLED',
                EnableTokenRevocation: true,
                SupportedIdentityProviders: ['COGNITO'],
                CallbackURLs: ['https://app.example.com/callback'],
            });
        });

        test('token lifetimes are rendered in minutes (refresh: 30 days = 43200 minutes)', () => {
            template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
                AccessTokenValidity: 60,
                IdTokenValidity: 60,
                RefreshTokenValidity: 43200,
                TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'minutes' },
            });
        });

        test('the client may request the two custom scopes of the resource server', () => {
            template.hasResourceProperties('AWS::Cognito::UserPoolResourceServer', {
                Identifier: 'items-api',
                Scopes: [
                    Match.objectLike({ ScopeName: 'items.read' }),
                    Match.objectLike({ ScopeName: 'items.write' }),
                ],
            });
            template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
                AllowedOAuthScopes: Match.arrayWith([
                    'openid',
                    { 'Fn::Join': ['', [{ Ref: Match.stringLikeRegexp('ItemsResourceServer') }, '/items.read']] },
                    { 'Fn::Join': ['', [{ Ref: Match.stringLikeRegexp('ItemsResourceServer') }, '/items.write']] },
                ]),
            });
        });

        test('no self sign-up, strong password policy, TOTP only', () => {
            template.hasResourceProperties('AWS::Cognito::UserPool', {
                AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
                Policies: { PasswordPolicy: Match.objectLike({ MinimumLength: 12, RequireSymbols: true }) },
                EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            });
        });
    });

    describe('JWT authorizer', () => {
        test('validates the user pool issuer and the app client id as audience', () => {
            template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
                AuthorizerType: 'JWT',
                IdentitySource: ['$request.header.Authorization'],
                JwtConfiguration: {
                    Audience: [{ Ref: Match.stringLikeRegexp('UserPoolSpaClient') }],
                    Issuer: { 'Fn::Join': ['', ['https://cognito-idp.ap-northeast-1.amazonaws.com/', { Ref: Match.stringLikeRegexp('UserPool') }]] },
                },
            });
        });
    });

    describe('Items function', () => {
        test('decodes base64 bodies: HTTP API encodes them when the content type is not textual', () => {
            template.hasResourceProperties('AWS::Lambda::Function', {
                Code: { ZipFile: Match.stringLikeRegexp('isBase64Encoded[\\s\\S]*b64decode') },
            });
        });
    });

    describe('Routes', () => {
        test('exactly three routes, no explicit OPTIONS route (CORS preflight is answered by the API)', () => {
            template.resourceCountIs('AWS::ApiGatewayV2::Route', 3);
        });

        test('GET /health is the only public route', () => {
            template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'GET /health', AuthorizationType: 'NONE' });
            const routes = template.findResources('AWS::ApiGatewayV2::Route');
            const publicRoutes = Object.values(routes).filter((r) => r.Properties.AuthorizationType !== 'JWT');
            expect(publicRoutes).toHaveLength(1);
        });

        test.each([
            ['GET /items', '/items.read'],
            ['POST /items', '/items.write'],
        ])('%s requires the %s scope', (routeKey, scope) => {
            template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
                RouteKey: routeKey,
                AuthorizationType: 'JWT',
                AuthorizerId: { Ref: Match.stringLikeRegexp('CognitoJwt') },
                AuthorizationScopes: [{ 'Fn::Join': ['', [{ Ref: Match.stringLikeRegexp('ItemsResourceServer') }, scope]] }],
            });
        });

        test('all integrations are Lambda proxy with payload format 2.0', () => {
            const integrations = template.findResources('AWS::ApiGatewayV2::Integration');
            expect(Object.keys(integrations)).toHaveLength(3);
            Object.values(integrations).forEach((i) => {
                expect(i.Properties.IntegrationType).toBe('AWS_PROXY');
                expect(i.Properties.PayloadFormatVersion).toBe('2.0');
            });
        });

        test('one invoke permission per route, scoped to the API and the path', () => {
            template.resourceCountIs('AWS::Lambda::Permission', 3);
            template.hasResourceProperties('AWS::Lambda::Permission', {
                Principal: 'apigateway.amazonaws.com',
                SourceArn: { 'Fn::Join': ['', Match.arrayWith([{ Ref: Match.stringLikeRegexp('HttpApi') }, '/*/*/health'])] },
            });
        });
    });

    describe('API and stage', () => {
        test('CORS allows only the configured origin and the Authorization header', () => {
            template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
                ProtocolType: 'HTTP',
                CorsConfiguration: {
                    AllowOrigins: ['https://app.example.com'],
                    AllowHeaders: ['authorization', 'content-type'],
                    AllowMethods: ['GET', 'POST', 'OPTIONS'],
                    MaxAge: 600,
                },
            });
        });

        test('one $default stage with auto deploy, throttling and JSON access logs', () => {
            template.resourceCountIs('AWS::ApiGatewayV2::Stage', 1);
            const stage = Object.values(template.findResources('AWS::ApiGatewayV2::Stage'))[0];
            expect(stage.Properties.StageName).toBe('$default');
            expect(stage.Properties.AutoDeploy).toBe(true);
            expect(stage.Properties.DefaultRouteSettings).toEqual({ ThrottlingBurstLimit: 100, ThrottlingRateLimit: 50 });
            expect(stage.Properties.AccessLogSettings.DestinationArn['Fn::GetAtt'][0]).toMatch(/^AccessLogGroup/);
            const format = JSON.parse(stage.Properties.AccessLogSettings.Format);
            expect(format).toMatchObject({
                requestId: '$context.requestId',
                status: '$context.status',
                authorizerError: '$context.authorizer.error',
            });
        });

        test('access log group has a retention period', () => {
            template.hasResourceProperties('AWS::Logs::LogGroup', {
                LogGroupName: '/aws/apigateway/example-test-http-api-jwt/access',
                RetentionInDays: 14,
            });
        });
    });

    describe('Lambda', () => {
        test('functions use the latest Python runtime, arm64 and JSON logs', () => {
            const fns = template.findResources('AWS::Lambda::Function');
            expect(Object.keys(fns)).toHaveLength(2);
            Object.values(fns).forEach((f) => {
                expect(f.Properties.Runtime).toBe('python3.15');
                expect(f.Properties.Architectures).toEqual(['arm64']);
                expect(f.Properties.LoggingConfig.LogFormat).toBe('JSON');
            });
        });

        test('execution roles have no managed policies', () => {
            const roles = template.findResources('AWS::IAM::Role');
            Object.values(roles).forEach((r) => expect(r.Properties.ManagedPolicyArns).toBeUndefined());
        });
    });

    test('parameters drive throttling', () => {
        const t = Template.fromStack(buildStack(testParams((p) => ({ ...p, throttle: { rateLimit: 5, burstLimit: 10 } }))));
        t.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
            DefaultRouteSettings: { ThrottlingBurstLimit: 10, ThrottlingRateLimit: 5 },
        });
    });
});
