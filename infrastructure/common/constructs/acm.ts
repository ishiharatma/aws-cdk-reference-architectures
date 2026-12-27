import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as route53 from "aws-cdk-lib/aws-route53";
import { Construct } from 'constructs';
import { C_RESOURCE } from "../constants";

/** Properties for {@link AcmConstruct}. */
interface AcmProps {
  readonly hostedZone: route53.IHostedZone;
  readonly domainName: string;
}

/**
 * Issues a DNS-validated ACM certificate for a domain and its wildcard (`*.domain`)
 * subdomains, validated through the given Route 53 hosted zone.
 */
export class AcmConstruct extends Construct {
  public readonly certificate: acm.ICertificate;

    /** Creates the certificate and its DNS validation records. */
    constructor(scope: Construct, id: string, props: AcmProps) {
        super(scope, id);
        const commonName = `*.${props.domainName}`;
        this.certificate = new acm.Certificate(this, C_RESOURCE, {
            domainName: props.domainName,
            validation: acm.CertificateValidation.fromDns(props.hostedZone),
            subjectAlternativeNames: [commonName],
        });
    }
}