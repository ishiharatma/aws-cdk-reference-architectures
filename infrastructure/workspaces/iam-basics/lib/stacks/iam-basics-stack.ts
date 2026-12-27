import { Environment } from '@common/parameters/environments';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import { SwitchRoleUser } from 'lib/constructs/iam-user-with-switch-role';
import { IAMUserWithPassword } from 'lib/constructs/iam-user-with-password';
import { IamUserGroup } from 'lib/constructs/iam-user-with-group';

/** Props for {@link IamBasicsStack}: project/environment names and deletion settings. */
export interface StackProps extends cdk.StackProps {
  readonly project: string;
  readonly environment: Environment;
  readonly isAutoDeleteObject: boolean;
}

/** Sample IAM users: a default user, password users, a group-managed user and a switch-role user. */
export class IamBasicsStack extends cdk.Stack {
  /** Creates the sample users through the constructs in `lib/constructs`. */
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    // Create IAM User CDKDefaultUser
    new iam.User(this, 'CDKDefaultUser', {});

    // Create IAM User with Password
    new IAMUserWithPassword(this, 'UserWithPassword');
    // Create IAM User with Group
    new IamUserGroup(this, 'UserGroup');

    // Create IAM User for Switch Role
    new SwitchRoleUser(this, 'SwitchRoleUser');


  }
}
