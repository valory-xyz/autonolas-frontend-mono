import { ServiceStatusInfo } from 'libs/feature-service-status-info/src/lib/ServiceStatusInfo';

import { useHealthCheckup } from 'common-util/hooks/useHealthCheckup';

const MINUTE = 60 * 1000;

export const ServiceStatus = () => {
  const [isHealthy] = useHealthCheckup(`${process.env.NEXT_PUBLIC_PFP_URL}/healthcheck`, MINUTE);

  return <ServiceStatusInfo isHealthy={isHealthy} appType="iekit" />;
};
