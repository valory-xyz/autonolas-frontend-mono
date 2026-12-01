import { Alert, Collapse, Descriptions, Flex, Space, Table, Tag, Typography } from 'antd';
import type { Hex } from 'viem';
import { formatEther } from 'viem';

import { formatWeiNumber } from 'libs/util-functions/src';
import type { StakingContract } from 'types';

import type { ClaimPlan, PlanStep, TargetPlan } from 'common-util/functions/historical-claim-plan';
import { isOrbitChainId } from 'common-util/functions/arbitrum-bridge';

const { Text } = Typography;
const TABLE_SCROLL_HEIGHT = 320;

export const formatOlas = (wei: bigint) =>
  `${formatWeiNumber({ value: formatEther(wei), maximumFractionDigits: 4 })} OLAS`;

/** Compresses sorted epochs into ranges, e.g. [40, 41, 43] -> "40–41, 43". */
export const formatEpochs = (epochs: number[]) => {
  const ranges: string[] = [];
  let start: number | null = null;
  epochs.forEach((epoch, i) => {
    if (start === null) start = epoch;
    if (epochs[i + 1] !== epoch + 1) {
      ranges.push(start === epoch ? `${epoch}` : `${start}–${epoch}`);
      start = null;
    }
  });
  return ranges.join(', ');
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Why a target needs the transactions it does, in the order the cursor moves. */
export const describeTargetPlan = (target: TargetPlan, epochsPerTransaction: number) => {
  if (target.status === 'unverified') {
    return `Not planned: ${target.unverifiedReason ?? 'the quote is incomplete.'}`;
  }
  if (target.status === 'no-effect') {
    const shared =
      target.sharedRefundEpochs.length > 0
        ? ` Epoch ${formatEpochs(target.sharedRefundEpochs)} has no vote weight and is returned by a claim that reaches it first.`
        : '';
    return `Skipped: epochs ${target.cursor}–${target.bound - 1} pay nothing and return nothing.${shared}`;
  }
  const parts = [`Cursor at epoch ${target.cursor}.`];
  if (target.advanceOnlyEpochs.length > 0) {
    parts.push(
      `Epoch${target.advanceOnlyEpochs.length === 1 ? '' : 's'} ${formatEpochs(target.advanceOnlyEpochs)} ${
        target.advanceOnlyEpochs.length === 1 ? 'has' : 'have'
      } no effect but must be processed to reach epoch ${target.lastEffectEpoch}.`,
    );
  }
  parts.push(
    `${plural(target.stepCount, 'transaction')} of up to ${plural(epochsPerTransaction, 'epoch')}.`,
  );
  if (target.removedEpoch > 0) {
    parts.push(
      `Removed in epoch ${target.removedEpoch}; claimable up to epoch ${target.bound - 1}.`,
    );
  }
  if (target.unverifiedReason) parts.push(`Unverified: ${target.unverifiedReason}`);
  return parts.join(' ');
};

type Named = { name: string; isKnown: boolean };
const nameOf = (target: Hex, contracts: StakingContract[]): Named => {
  const match = contracts.find((c) => c.address.toLowerCase() === target.toLowerCase());
  if (match?.metadata?.name) return { name: match.metadata.name, isKnown: true };
  return { name: `0x${target.slice(-40, -36)}…${target.slice(-4)}`, isKnown: false };
};

const TargetName = ({
  target,
  removedEpoch,
  contracts,
}: {
  target: Hex;
  removedEpoch: number;
  contracts: StakingContract[];
}) => {
  const { name } = nameOf(target, contracts);
  return (
    <Space size={4} wrap>
      <Text>{name}</Text>
      {removedEpoch > 0 && <Tag>Removed</Tag>}
    </Space>
  );
};

const stepNeedsBridgeFee = (step: PlanStep) =>
  step.entries.some((e) => e.incentive > BigInt(0) && isOrbitChainId(e.chainId));

export const PlanSummary = ({ plan }: { plan: ClaimPlan }) => {
  const bridgeSteps = plan.steps.filter(stepNeedsBridgeFee).length;
  return (
    <Flex vertical gap={12}>
      <Descriptions size="small" column={1} bordered>
        <Descriptions.Item label="Expected staking incentives">
          {formatOlas(plan.incentive)}
          {!plan.isComplete && <Tag style={{ marginLeft: 8 }}>Unverified</Tag>}
        </Descriptions.Item>
        <Descriptions.Item label="Returned to staking inflation">
          {formatOlas(plan.returnAmount)}
        </Descriptions.Item>
        <Descriptions.Item label="Transactions required">
          {`${plan.steps.length} (each processes up to ${plural(
            plan.maxNumClaimingEpochs,
            'epoch',
          )} per staking contract, read from the Dispenser)`}
        </Descriptions.Item>
        <Descriptions.Item label="Fees">
          {bridgeSteps > 0
            ? `${plural(bridgeSteps, 'transaction')} bridge to an Orbit chain and need ETH for the L2 message. Each fee, and the gas, is quoted when that transaction is simulated, right before you sign it.`
            : 'Gas only; it is estimated when each transaction is simulated, right before you sign it.'}
        </Descriptions.Item>
      </Descriptions>
      {!plan.isComplete && (
        <Alert
          type="warning"
          showIcon
          message="Part of this plan is unverified"
          description="Some epochs could not be quoted. Their amounts are not included, and the simulation before each transaction shows what it really does."
          data-testid="plan-unverified"
        />
      )}
    </Flex>
  );
};

export const TargetsTable = ({
  plan,
  contracts,
}: {
  plan: ClaimPlan;
  contracts: StakingContract[];
}) => {
  const columns = [
    {
      title: 'Staking contract',
      key: 'target',
      render: (_: unknown, t: TargetPlan) => (
        <TargetName target={t.target} removedEpoch={t.removedEpoch} contracts={contracts} />
      ),
    },
    { title: 'Chain', dataIndex: 'chainId', width: 80 },
    {
      title: 'Incentive',
      key: 'incentive',
      width: 130,
      render: (_: unknown, t: TargetPlan) => formatOlas(t.incentive),
    },
    {
      title: 'Return',
      key: 'return',
      width: 130,
      render: (_: unknown, t: TargetPlan) => formatOlas(t.returnAmount),
    },
    {
      title: 'Plan',
      key: 'plan',
      render: (_: unknown, t: TargetPlan) => (
        <Text type={t.status === 'planned' ? undefined : 'secondary'}>
          {describeTargetPlan(t, plan.maxNumClaimingEpochs)}
        </Text>
      ),
    },
  ];
  const planned = plan.targets.filter((t) => t.status === 'planned');
  const skipped = plan.targets.filter((t) => t.status !== 'planned');
  return (
    <Collapse
      // Open, so the cursor advances each contract needs are shown without a click.
      defaultActiveKey={['planned']}
      items={[
        {
          key: 'planned',
          label: `Staking contracts in the plan (${planned.length})`,
          children: (
            <Table
              size="small"
              scroll={{ y: TABLE_SCROLL_HEIGHT }}
              columns={columns}
              dataSource={planned}
              pagination={false}
              rowKey={(t) => `${t.chainId}:${t.target}`}
            />
          ),
        },
        {
          key: 'skipped',
          label: `Not in the plan (${skipped.length})`,
          children: (
            <Table
              size="small"
              scroll={{ y: TABLE_SCROLL_HEIGHT }}
              columns={columns}
              dataSource={skipped}
              pagination={false}
              rowKey={(t) => `${t.chainId}:${t.target}`}
            />
          ),
        },
      ]}
    />
  );
};

export const NextStep = ({
  step,
  index,
  total,
  contracts,
}: {
  step: PlanStep;
  index: number;
  total: number;
  contracts: StakingContract[];
}) => (
  <Flex vertical gap={8} data-testid="next-step">
    <Space size={8} wrap>
      <Text strong>{`Next: transaction ${index + 1} of ${total}`}</Text>
      {step.isUnverified && <Tag>Unverified</Tag>}
      {step.incentive === BigInt(0) && step.returnAmount === BigInt(0) && (
        <Tag color="default">Cursor advance only</Tag>
      )}
    </Space>
    <Text type="secondary">
      {`Pays ${formatOlas(step.incentive)} and returns ${formatOlas(step.returnAmount)} to staking inflation.`}
    </Text>
    <Table
      size="small"
      pagination={false}
      rowKey={(e) => `${e.chainId}:${e.target}`}
      dataSource={step.entries}
      columns={[
        {
          title: 'Staking contract',
          key: 'target',
          render: (_: unknown, e: PlanStep['entries'][number]) => (
            <TargetName target={e.target} removedEpoch={0} contracts={contracts} />
          ),
        },
        { title: 'Chain', dataIndex: 'chainId', width: 80 },
        {
          title: 'Epochs',
          key: 'epochs',
          width: 110,
          render: (_: unknown, e: PlanStep['entries'][number]) =>
            e.toEpoch - e.fromEpoch === 1 ? `${e.fromEpoch}` : `${e.fromEpoch}–${e.toEpoch - 1}`,
        },
        {
          title: 'Effect',
          key: 'effect',
          render: (_: unknown, e: PlanStep['entries'][number]) =>
            e.isCursorAdvanceOnly ? (
              <Text type="secondary">Advances the cursor only</Text>
            ) : (
              <Text>{`${formatOlas(e.incentive)} paid, ${formatOlas(e.returnAmount)} returned`}</Text>
            ),
        },
      ]}
    />
  </Flex>
);
