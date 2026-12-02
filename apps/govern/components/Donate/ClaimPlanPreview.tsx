import { Alert, Button, Collapse, Descriptions, Flex, Space, Table, Tag, Typography } from 'antd';
import type { Hex } from 'viem';
import { formatEther } from 'viem';

import { formatWeiNumber } from 'libs/util-functions/src';
import type { StakingContract } from 'types';

import type { ClaimDifference, PreparedSummary } from 'common-util/functions/claim-batches';
import type { ClaimPlan, PlanStep, TargetPlan } from 'common-util/functions/historical-claim-plan';
import type { PreparedClaim } from 'hooks/useClaimStakingIncentivesBatch';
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
          {formatOlas(plan.returnAmount + plan.withheldReturn)}
          {plan.withheldReturn > BigInt(0) &&
            ` (incl. ${formatOlas(plan.withheldReturn)} of withheld credit)`}
        </Descriptions.Item>
        <Descriptions.Item label="Transactions required">
          {`${plan.steps.length} (each processes up to ${plural(
            plan.maxNumClaimingEpochs,
            'epoch',
          )} per staking contract, read from the Dispenser)`}
        </Descriptions.Item>
        <Descriptions.Item label="Fees">
          {bridgeSteps > 0
            ? `${plural(bridgeSteps, 'transaction')} bridge to an Orbit chain and need ETH for the L2 message. Each transaction's ETH and gas are shown for confirmation after it is simulated, before the wallet opens.`
            : "Gas only; each transaction's gas estimate is shown for confirmation after it is simulated, before the wallet opens."}
        </Descriptions.Item>
      </Descriptions>
      {!plan.isComplete && (
        <Alert
          type="warning"
          showIcon
          message="Some staking contracts could not be fully quoted"
          description="They are listed under “Not in the plan” with the reason, and nothing is sent for them. Refresh to quote them again."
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

const formatEth = (wei: bigint) => `${formatEther(wei)} ETH`;

const epochLabel = ([from, to]: [number, number]) =>
  to - from <= 1 ? `epoch ${from}` : `epochs ${from}–${to - 1}`;

/** One reviewed field that the prepared claim changes, in words. */
export const describeDifference = (d: ClaimDifference, contracts: StakingContract[]) => {
  const nameOfKey = (key: string) => {
    const [chainId, target] = key.split(':');
    return `${nameOf(target as Hex, contracts).name} (chain ${chainId})`;
  };
  switch (d.kind) {
    case 'targets':
      return 'The staking contracts in this transaction changed.';
    case 'numClaimedEpochs':
      return `Epochs per contract: ${d.before} → ${d.after}.`;
    case 'epochs':
      return `${nameOfKey(d.key)}: ${epochLabel(d.before)} → ${epochLabel(d.after)}.`;
    case 'incentive':
      return `${nameOfKey(d.key)} incentive: ${formatOlas(d.before)} → ${formatOlas(d.after)}.`;
    case 'returnAmount':
      return `${nameOfKey(d.key)} return: ${formatOlas(d.before)} → ${formatOlas(d.after)}.`;
    case 'withheldReturn':
      return `Withheld credit returned on chain ${d.chainId}: ${formatOlas(d.before)} → ${formatOlas(d.after)}.`;
    case 'value':
      return `ETH attached: ${formatEth(d.before)} → ${formatEth(d.after)}.`;
    default: {
      const unhandled: never = d;
      return JSON.stringify(unhandled);
    }
  }
};

/**
 * The simulated transaction, as it will be signed: what each contract gets and returns, the
 * withheld credit returned, the ETH attached and the gas estimate. Shown before the wallet opens.
 */
export const PreparedClaimPanel = ({
  prepared,
  contracts,
  isBusy,
  canConfirm,
  onConfirm,
  onBack,
}: {
  prepared: PreparedClaim;
  contracts: StakingContract[];
  isBusy: boolean;
  canConfirm: boolean;
  onConfirm: () => void;
  onBack: () => void;
}) => {
  const { summary, differences, reviewedAgainst } = prepared;
  const totalReturn =
    summary.entries.reduce((s, e) => s + e.returnAmount, BigInt(0)) +
    summary.withheldReturns.reduce((s, w) => s + w.amount, BigInt(0));
  return (
    <Flex vertical gap={12} data-testid="prepared-claim">
      <Text strong>Review the prepared transaction</Text>
      {differences.length > 0 && (
        <Alert
          type="warning"
          showIcon
          data-testid="prepared-differences"
          message={
            reviewedAgainst === 'plan'
              ? 'This transaction differs from the plan you reviewed'
              : 'This transaction changed since you confirmed it'
          }
          description={
            <ul style={{ margin: 0, paddingLeft: 16 }}>
              {differences.map((d, i) => (
                <li key={i}>{describeDifference(d, contracts)}</li>
              ))}
            </ul>
          }
        />
      )}
      <Table
        size="small"
        pagination={false}
        rowKey={(e) => `${e.chainId}:${e.target}`}
        dataSource={summary.entries}
        columns={[
          {
            title: 'Staking contract',
            key: 'target',
            render: (_: unknown, e: PreparedSummary['entries'][number]) => (
              <TargetName target={e.target} removedEpoch={0} contracts={contracts} />
            ),
          },
          { title: 'Chain', dataIndex: 'chainId', width: 80 },
          {
            title: 'Epochs',
            key: 'epochs',
            width: 110,
            render: (_: unknown, e: PreparedSummary['entries'][number]) =>
              epochLabel([e.fromEpoch, e.toEpoch]),
          },
          {
            title: 'Effect',
            key: 'effect',
            render: (_: unknown, e: PreparedSummary['entries'][number]) =>
              `${formatOlas(e.incentive)} paid, ${formatOlas(e.returnAmount)} returned`,
          },
        ]}
      />
      <Descriptions size="small" column={1} bordered>
        <Descriptions.Item label="Returned to staking inflation">
          {formatOlas(totalReturn)}
          {summary.withheldReturns.length > 0 &&
            ` (incl. withheld credit: ${summary.withheldReturns
              .map((w) => `${formatOlas(w.amount)} on chain ${w.chainId}`)
              .join(', ')})`}
        </Descriptions.Item>
        <Descriptions.Item label="ETH attached">{formatEth(summary.value)}</Descriptions.Item>
        <Descriptions.Item label="Gas estimate">
          {`${summary.gas.toString()} gas`}
          {summary.maxGasCost === null
            ? ' (fee could not be estimated)'
            : `, up to ${formatEth(summary.maxGasCost)}`}
        </Descriptions.Item>
      </Descriptions>
      <Space size={8} wrap>
        <Button
          type="primary"
          size="large"
          loading={isBusy}
          disabled={!canConfirm}
          onClick={onConfirm}
        >
          {differences.length > 0 ? 'Confirm the changed transaction' : 'Confirm and open wallet'}
        </Button>
        <Button size="large" disabled={isBusy} onClick={onBack}>
          Back to the plan
        </Button>
      </Space>
      <Text type="secondary">
        Confirming simulates it once more; if anything above changes, you are asked again.
      </Text>
    </Flex>
  );
};
