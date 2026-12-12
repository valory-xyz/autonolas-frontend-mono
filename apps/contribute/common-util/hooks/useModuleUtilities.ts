import { useAppSelector } from 'store/setup';

export const useModuleUtilities = () => {
  const { moduleDetails, moduleDetailsAttributeId, isModuleDetailsLoading } = useAppSelector(
    (state) => state.setup,
  );

  return {
    moduleDetails,
    isModuleDetailsLoading,
    moduleDetailsAttributeId,
  };
};
