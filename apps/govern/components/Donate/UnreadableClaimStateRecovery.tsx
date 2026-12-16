import { useState, useSyncExternalStore } from 'react';
import { useStore } from 'react-redux';
import { Alert, Button, Checkbox, Space, Typography } from 'antd';

import { getErrorMessage } from 'libs/util-functions/src';
import { type RootState, selectPersistedState } from 'store/index';
import {
  resetUnreadableClaimState,
  subscribeToClaimStateRecovery,
  unreadableClaimStateSnapshot,
} from 'store/persist';

const emptySnapshot = () => null;

const Recovery = ({ snapshot }: { snapshot: string }) => {
  const store = useStore<RootState>();
  const [checked, setChecked] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string>();

  const reset = async () => {
    if (!checked || resetting) return;
    setError(undefined);
    setResetting(true);
    try {
      const restored = await resetUnreadableClaimState(snapshot, () =>
        selectPersistedState(store.getState().govern),
      );
      if (!restored) setError('Saved claim activity changed. Check your wallet and try again.');
    } catch (cause) {
      setError(getErrorMessage(cause));
    } finally {
      setResetting(false);
    }
  };

  return (
    <Alert
      showIcon
      type="warning"
      message="Unable to read saved claim activity"
      description={
        <Space direction="vertical">
          <Typography.Text>
            Check all wallets you used here for pending claim or retain transactions before
            resetting. A backup of the unreadable data stays in this browser.
          </Typography.Text>
          <Checkbox checked={checked} onChange={(event) => setChecked(event.target.checked)}>
            I checked those wallets and found no pending transactions.
          </Checkbox>
          <Button size="small" loading={resetting} disabled={!checked} onClick={reset}>
            Back up and reset saved activity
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

export const UnreadableClaimStateRecovery = () => {
  const snapshot = useSyncExternalStore(
    subscribeToClaimStateRecovery,
    unreadableClaimStateSnapshot,
    emptySnapshot,
  );
  return snapshot === null ? null : <Recovery key={snapshot} snapshot={snapshot} />;
};
