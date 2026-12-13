import { Alert, Card, Typography } from 'antd';
import styled from 'styled-components';

import { ConnectWallet } from './ConnectWallet';
import { StakingStepper } from './StakingStepper';
import { useAppSelector } from 'store/setup';

const { Title } = Typography;

const Root = styled.div`
  max-width: 640px;
  margin: auto;
`;

export const StakingPage = () => {
  const account = useAppSelector((state) => state?.setup?.account);

  return (
    <Root>
      <Card bordered={false}>
        <Alert
          type="warning"
          showIcon
          className="mb-16"
          message="Contribute staking is temporarily unavailable. New sign-ups are not available at this time."
        />
        <Title level={4}>Set up staking</Title>
        {account ? <StakingStepper profile={null} /> : <ConnectWallet />}
      </Card>
    </Root>
  );
};
