import { GetStaticPaths, GetStaticProps } from 'next';
import { getAddress, isAddress } from 'viem';

import { truncateAddress } from 'libs/util-functions/src';

import { Profile } from 'components/Profile';
import Meta from 'components/meta';

type ProfilePageProps = {
  id: string;
  pageTitle: string;
  description: string;
};

/** Profiles are one per wallet, so they are rendered on first request rather than at build. */
export const getStaticPaths: GetStaticPaths = async () => ({ paths: [], fallback: 'blocking' });

const toProps = (id: string): ProfilePageProps => {
  const name = truncateAddress(id);
  return {
    id,
    pageTitle: `${name}'s Profile`,
    description: `View ${name}'s Olas Contribute profile: badge level and staking details.`,
  };
};

export const getStaticProps: GetStaticProps<ProfilePageProps> = async ({ params }) => {
  const id = String(params?.id ?? '');
  if (!isAddress(id, { strict: false })) return { notFound: true };

  // One URL per wallet keeps crawlers from seeing lowercase and checksummed variants as duplicates.
  const checksummed = getAddress(id);
  if (checksummed !== id) {
    return { redirect: { destination: `/profile/${checksummed}`, permanent: false } };
  }

  return { props: toProps(id) };
};

const ProfilePage = ({ id, pageTitle, description }: ProfilePageProps) => (
  <>
    <Meta pageTitle={pageTitle} description={description} pageUrl={`profile/${id}`} />
    <Profile />
  </>
);

export default ProfilePage;
