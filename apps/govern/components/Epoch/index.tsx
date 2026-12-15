import { Button, Card, Skeleton, Typography } from 'antd';
import isNumber from 'lodash/isNumber';
import { useEffect, useState } from 'react';
import styled from 'styled-components';
import { useAccount } from 'wagmi';

import { NA } from 'libs/util-constants/src';
import { notifyError, notifySuccess } from 'libs/util-functions/src';

import { checkpointRequest } from 'common-util/functions';
import { EpochData } from 'common-util/functions/fetchEpochData';
import { getFullFormattedDate } from 'common-util/functions/time';

import { ClaimStakingIncentives } from '../Donate/ClaimStakingIncentives';
import { RetainStakingIncentives } from '../Donate/RetainStakingIncentives';
import { useThresholdData } from '../Donate/hooks';
import { EpochCheckpointRow, EpochStatus } from './styles';

const { Title, Paragraph, Text } = Typography;

// Disable if the "Start new epoch" button should be shown
const isStartNewEpochShown = false;

// Set to true to temporarily disable the "Start new epoch" button
const isStartNewEpochDisabled = false;

const StyledMain = styled.main`
  display: flex;
  flex-direction: column;
  max-width: 946px;
  margin: 0 auto;
`;

type EpochPageProps = {
  initialEpochData?: EpochData | null;
};

export const EpochPage = ({ initialEpochData }: EpochPageProps) => {
  const { address: account } = useAccount();
  const [isCheckpointLoading, setIsCheckpointLoading] = useState(false);
  const [hasMounted, setHasMounted] = useState(false);

  useEffect(() => setHasMounted(true), []);

  const {
    isDataLoading,
    refetchData,
    epochCounter: hookEpochCounter,
    prevEpochEndTime: hookPrevEpochEndTime,
    epochLength: hookEpochLength,
    nextEpochEndTime: hookNextEpochEndTime,
  } = useThresholdData();

  // Use ISR data as fallback while hooks are loading
  const epochCounter = hookEpochCounter ?? initialEpochData?.epochCounter;
  const prevEpochEndTime = hookPrevEpochEndTime ?? initialEpochData?.prevEpochEndTime;
  const epochLength = hookEpochLength ?? initialEpochData?.epochLength;
  const nextEpochEndTime = hookNextEpochEndTime ?? initialEpochData?.nextEpochEndTime;

  const onCheckpoint = async () => {
    if (!account) return;

    try {
      setIsCheckpointLoading(true);
      await checkpointRequest({ account });
      await refetchData();
      notifySuccess('Started new epoch');
    } catch (error) {
      console.error(error);
      notifyError('Error occurred on starting new epoch');
    } finally {
      setIsCheckpointLoading(false);
    }
  };

  const epochStatusList = [
    {
      text: 'Earliest possible expected end time',
      value: hasMounted
        ? nextEpochEndTime
          ? getFullFormattedDate(nextEpochEndTime * 1000)
          : NA
        : null,
    },
    {
      text: 'Epoch length',
      value: isNumber(epochLength) ? `${epochLength / 3600 / 24} days` : NA,
    },
    {
      text: 'Previous epoch end time',
      value: hasMounted
        ? prevEpochEndTime
          ? getFullFormattedDate(prevEpochEndTime * 1000)
          : NA
        : null,
    },
    {
      text: 'Epoch counter',
      value: epochCounter || NA,
    },
  ];

  const isExpectedEndTimeInFuture = (nextEpochEndTime || 0) * 1000 > Date.now();

  return (
    <StyledMain>
      <Card>
        <Title level={3} className="mt-0">
          Epoch Status
        </Title>

        {epochStatusList.map(({ text, value }, index) => (
          <EpochStatus key={`epoch-section-${index}`}>
            <Title level={5}>{`${text}:`}</Title>
            {(isDataLoading && !initialEpochData) || value === null ? (
              <Skeleton.Input size="small" active />
            ) : (
              <Paragraph>{value}</Paragraph>
            )}
          </EpochStatus>
        ))}

        <EpochCheckpointRow>
          {isStartNewEpochShown && (
            <Button
              size="large"
              type="primary"
              loading={isCheckpointLoading}
              disabled={
                !account || isDataLoading || isExpectedEndTimeInFuture || isStartNewEpochDisabled
              }
              onClick={onCheckpoint}
            >
              Start new epoch
            </Button>
          )}

          <Text type="secondary">New epochs must be manually triggered by community members</Text>
          <ClaimStakingIncentives />
          <RetainStakingIncentives />
        </EpochCheckpointRow>
      </Card>
    </StyledMain>
  );
};
