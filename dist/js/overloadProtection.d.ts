import { TOverloadProtection } from "./typeDefinitions";
declare function overloadProtectionFactory(config: TOverloadProtection | undefined): {
    canAccept: () => boolean;
    /**
     * @param nr the number of pipelines wanted
     * @returns the number of pipelines that has been given, which can be lower than nr when not
     *  enough are left (endPipeline must be called with this number, not with nr)
     */
    startPipeline: (nr?: number) => number;
    endPipeline: (nr?: number) => void;
    addExtraDrops: (nr?: number) => void;
};
export { overloadProtectionFactory };
