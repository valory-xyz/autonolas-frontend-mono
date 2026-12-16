import { Alert, Button, Space, Typography } from 'antd';
import { useState } from 'react';
import { useAccount } from 'wagmi';

import { clearUnreadableWalletRequest } from 'common-util/functions/shared-wallet-request';
import { getErrorMessage } from 'libs/util-functions/src';

export const UnreadableWalletRecovery = ({ snapshot }: { snapshot: string }) => {
  const { address: account } = useAccount();
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<string>();

  const clear = async () => {
    if (!account || clearing) return;
    setError(undefined);
    setClearing(true);
    try {
      if (!(await clearUnreadableWalletRequest(account, snapshot))) {
        setError('The request changed or is still open in another tab.');
      }
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setClearing(false);
    }
  };

  return (
    <Alert
      showIcon
      type="warning"
      message="Unable to read a saved wallet request"
      description={
        <Space direction="vertical">
          <Typography.Text>
            Check your wallet and clear this record only if the earlier request was never sent.
          </Typography.Text>
          <Button size="small" loading={clearing} disabled={!account} onClick={clear}>
            Clear unreadable request
          </Button>
          {error && (
            <Typography.Text role="alert" type="danger">
              {error}
            </Typography.Text>
          )}
        </Space>
      }
    />
  );
};
