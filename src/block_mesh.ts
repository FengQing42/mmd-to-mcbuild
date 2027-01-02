import { Atlas, TAtlasBlock } from './atlas';
import { AtlasPalette, EFaceVisibility } from './block_assigner';
import { BlockInfo } from './block_atlas';
import { ChunkedBufferGenerator, TBlockMeshBufferDescription } from './buffer';
import { RGBA, RGBA_255, RGBAUtil } from './colour';
import { AppRuntimeConstants } from './constants';
import { Ditherer } from './dither';
import { BlockMeshLighting } from './lighting';
import { LOC } from './localiser';
import { Palette } from './palette';
import { ProgressManager } from './progress';
import { StatusHandler } from './status';
import { ColourSpace, TOptional } from './util';

/* [2026-11-20] mmd-to-mcbuild 方案①：配块前饱和度倍率，环境变量 OTS_SAT 传入（默认 1.0 = 关闭） */
const SATURATION_FACTOR = (() => {
    const raw = process.env.OTS_SAT;
    if (raw && /^\d+(\.\d+)?$/.test(raw)) {
        const f = parseFloat(raw);
        if (f >= 1.0 && f <= 3.0) {
            // [R10 坑] 模块级代码不能调 LOGF（循环依赖期 undefined），用 console
            console.log(`[OTS_SAT] saturation factor = ${f}`);
            return f;
        }
    }
    return 1.0;
})();

/* [2026-11-20] mmd-to-mcbuild 方案①补充：蓝紫淡彩下限，环境变量 OTS_SAT_FLOOR（默认 0 = 关闭）。
   治"乘法拉不动的蓝紫倾向近白"（知更鸟头发/裙内衬实测 s 中位 0.036~0.115）。 */
const SATURATION_FLOOR = (() => {
    const raw = process.env.OTS_SAT_FLOOR;
    if (raw && /^\d+(\.\d+)?$/.test(raw)) {
        const f = parseFloat(raw);
        if (f > 0.0 && f <= 0.6) {
            console.log(`[OTS_SAT_FLOOR] pastel saturation floor = ${f}`);
            return f;
        }
    }
    return 0.0;
})();

/* [2027-01-02] mmd-to-mcbuild 体素 AO：OTS_VOXEL_AO=1 开启（默认关）。
   对每个体素按 26 邻域遮蔽量压暗颜色（只降亮度、保色相），凹处/接缝变暗、凸面与薄片不变。
   OTS_VOXEL_AO_STRENGTH 遮蔽强度（默认 0.5）；OTS_VOXEL_AO_BASE 平坦表面基准（默认 0.45）；
   OTS_VOXEL_AO_MIN 最暗系数下限（默认 0.45）。 */
const VOXEL_AO_ENABLED = process.env.OTS_VOXEL_AO === '1';
const _aoEnvUnit = (name: string, fallback: number): number => {
    const raw = process.env[name];
    if (raw && /^\d+(\.\d+)?$/.test(raw)) {
        const f = parseFloat(raw);
        if (f >= 0.0 && f <= 1.0) {
            return f;
        }
    }
    return fallback;
};
const VOXEL_AO_STRENGTH = _aoEnvUnit('OTS_VOXEL_AO_STRENGTH', 0.5);
const VOXEL_AO_BASE = _aoEnvUnit('OTS_VOXEL_AO_BASE', 0.45);
const VOXEL_AO_MIN = _aoEnvUnit('OTS_VOXEL_AO_MIN', 0.45);
const VOXEL_AO_NEIGHBOURS: Array<{ dx: number, dy: number, dz: number, w: number }> = (() => {
    const list: Array<{ dx: number, dy: number, dz: number, w: number }> = [];
    for (let dx = -1; dx <= 1; ++dx) {
        for (let dy = -1; dy <= 1; ++dy) {
            for (let dz = -1; dz <= 1; ++dz) {
                if (dx === 0 && dy === 0 && dz === 0) {
                    continue;
                }
                const n = Math.abs(dx) + Math.abs(dy) + Math.abs(dz);
                // 面邻居 1.0 / 边邻居 0.6 / 角邻居 0.3
                list.push({ dx: dx, dy: dy, dz: dz, w: n === 1 ? 1.0 : (n === 2 ? 0.6 : 0.3) });
            }
        }
    }
    return list;
})();
const VOXEL_AO_TOTAL_W = 6 * 1.0 + 12 * 0.6 + 8 * 0.3;
if (VOXEL_AO_ENABLED) {
    console.log(`[OTS_VOXEL_AO] strength=${VOXEL_AO_STRENGTH} base=${VOXEL_AO_BASE} min=${VOXEL_AO_MIN}`);
}
import { AppError, ASSERT } from './util/error_util';
import { LOGF } from './util/log_util';
import { Vector3 } from './vector';
import { Voxel, VoxelMesh } from './voxel_mesh';
import { AssignParams } from './worker_types';

interface Block {
    voxel: Voxel;
    blockInfo: BlockInfo;
}

interface GrassLikeBlock {
    hash: number;
    voxelColour: RGBA_255;
    errWeight: number;
    faceVisibility: EFaceVisibility;
}

export type FallableBehaviour = 'replace-falling' | 'replace-fallable' | 'place-string' | 'do-nothing';

export interface BlockMeshParams {
    textureAtlas: Atlas,
    blockPalette: Palette,
    colourSpace: ColourSpace,
    fallable: FallableBehaviour,
}

export class BlockMesh {
    private _blocksUsed: Set<string>;
    private _blocks: Map<number, Block>;
    //private _blocks: Block[];
    private _voxelMesh: VoxelMesh;
    private _atlas: Atlas;
    private _lighting: BlockMeshLighting;

    public static createFromVoxelMesh(voxelMesh: VoxelMesh, blockMeshParams: AssignParams.Input) {
        const blockMesh = new BlockMesh(voxelMesh);
        blockMesh._assignBlocks(blockMeshParams);

        //blockMesh._calculateLighting(blockMeshParams.lightThreshold);
        if (blockMeshParams.calculateLighting) {
            blockMesh._lighting.init();
            blockMesh._lighting.addSunLightValues();
            blockMesh._lighting.addEmissiveBlocks();
            blockMesh._lighting.addLightToDarkness(blockMeshParams.lightThreshold);
            blockMesh._lighting.dumpInfo();
        }

        return blockMesh;
    }

    private constructor(voxelMesh: VoxelMesh) {
        this._blocksUsed = new Set();
        this._blocks = new Map();
        this._voxelMesh = voxelMesh;
        this._atlas = Atlas.getVanillaAtlas()!;
        this._lighting = new BlockMeshLighting(this);
    }

    /**
     * Before we turn a voxel into a block we have the opportunity to alter the voxel's colour.
     * This is where the colour accuracy bands colours together and where dithering is calculated.
     */
    private _aoProbe = new Vector3(0, 0, 0);

    /**
     * [2027-01-02] mmd-to-mcbuild 体素 AO：26 邻域加权遮蔽 → 亮度系数（1.0 = 不变）。
     * 遮蔽量超过平坦表面基准（VOXEL_AO_BASE）的部分才压暗，保证「平坦表面不变暗、凹处才暗」。
     */
    private _computeVoxelAO(voxel: Voxel): number {
        if (!VOXEL_AO_ENABLED) {
            return 1.0;
        }
        const p = voxel.position;
        let occupied = 0;
        for (let i = 0; i < VOXEL_AO_NEIGHBOURS.length; ++i) {
            const n = VOXEL_AO_NEIGHBOURS[i];
            this._aoProbe.set(p.x + n.dx, p.y + n.dy, p.z + n.dz);
            if (this._voxelMesh.isVoxelAt(this._aoProbe)) {
                occupied += n.w;
            }
        }
        const occlusion = occupied / VOXEL_AO_TOTAL_W;
        const span = 1.0 - VOXEL_AO_BASE;
        if (span <= 0.0 || occlusion <= VOXEL_AO_BASE) {
            return 1.0;
        }
        let above = (occlusion - VOXEL_AO_BASE) / span;
        if (above > 1.0) {
            above = 1.0;
        }
        const factor = 1.0 - VOXEL_AO_STRENGTH * above;
        return factor < VOXEL_AO_MIN ? VOXEL_AO_MIN : factor;
    }

    private _getFinalVoxelColour(voxel: Voxel, blockMeshParams: AssignParams.Input) {
        /* [2026-11-20] mmd-to-mcbuild 方案①：饱和度提升（环境变量 OTS_SAT，默认 1.0）。
           在分 bin/抖动之前应用，治"高明度淡色（如知更鸟头发淡蓝）在色板空洞区塌缩成灰白"。 */
        let voxelColour = RGBAUtil.copy(voxel.colour);
        if (SATURATION_FACTOR !== 1.0) {
            voxelColour = RGBAUtil.adjustSaturation(voxelColour, SATURATION_FACTOR);
        }
        if (SATURATION_FLOOR > 0.0) {
            voxelColour = RGBAUtil.pastelFloor(voxelColour, SATURATION_FLOOR);
        }
        /* [2027-01-02] mmd-to-mcbuild 体素 AO：按邻域遮蔽压暗（OTS_VOXEL_AO=1，默认关）。 */
        if (VOXEL_AO_ENABLED) {
            const ao = this._computeVoxelAO(voxel);
            if (ao < 1.0) {
                voxelColour = {
                    r: voxelColour.r * ao,
                    g: voxelColour.g * ao,
                    b: voxelColour.b * ao,
                    a: voxelColour.a,
                };
            }
        }

        const binnedColour = RGBAUtil.bin(voxelColour, blockMeshParams.resolution);

        const ditheredColour: RGBA_255 = RGBAUtil.copy255(binnedColour);
        switch (blockMeshParams.dithering) {
            case 'off': {
                break;
            }
            case 'random': {
                Ditherer.ditherRandom(ditheredColour, blockMeshParams.ditheringMagnitude);
                break;
            }
            case 'ordered': {
                Ditherer.ditherOrdered(ditheredColour, voxel.position, blockMeshParams.ditheringMagnitude);
                break;
            }
        }

        /* [2026-12-12] mmd-to-mcbuild 最后一道闸：颜色到这一步必须有限。
           实测存在个别体素颜色为 NaN 的情况（纹理采样/体素合并的边界条件，带随机性），
           NaN 会让 getBlock 里所有候选的误差都是 NaN，比较全部失败，直接断言崩溃。
           兜底中灰，保证转换能跑完；数量极少，视觉上等于几个灰点。 */
        if (!Number.isFinite(ditheredColour.r) || !Number.isFinite(ditheredColour.g) || !Number.isFinite(ditheredColour.b)) {
            return { r: 128, g: 128, b: 128, a: 255 } as RGBA_255;
        }

        return ditheredColour;
    }

    private _assignBlocks(blockMeshParams: AssignParams.Input) {
        const atlas = Atlas.load(blockMeshParams.textureAtlas);
        ASSERT(atlas !== undefined, 'Could not load atlas');
        this._atlas = atlas;

        const palette = Palette.create();
        palette.add(blockMeshParams.blockPalette);
        ASSERT(palette !== undefined, 'Could not load palette');

        const atlasPalette = new AtlasPalette(atlas, palette);
        const allBlockCollection = atlasPalette.createBlockCollection([]);
        const nonFallableBlockCollection = atlasPalette.createBlockCollection(Array.from(AppRuntimeConstants.Get.FALLABLE_BLOCKS));
        const grassLikeBlocksBuffer: GrassLikeBlock[] = [];

        let countFalling = 0;
        const taskHandle = ProgressManager.Get.start('Assigning');
        const voxels = this._voxelMesh.getVoxels();
        for (let voxelIndex = 0; voxelIndex < voxels.length; ++voxelIndex) {
            ProgressManager.Get.progress(taskHandle, voxelIndex / voxels.length);

            // Convert the voxel into a block
            const voxel = voxels[voxelIndex];
            const voxelColour = this._getFinalVoxelColour(voxel, blockMeshParams);
            const faceVisibility = blockMeshParams.contextualAveraging ?
                this._voxelMesh.getFaceVisibility(voxel.position) :
                VoxelMesh.getFullFaceVisibility();
            let block = atlasPalette.getBlock(voxelColour, allBlockCollection, faceVisibility, blockMeshParams.errorWeight);

            // Check that this block meets the fallable behaviour, we may need
            // to choose a different block if the current one doesn't meet the requirements
            const isBlockFallable = AppRuntimeConstants.Get.FALLABLE_BLOCKS.has(block.name);
            const isBlockSupported = this._voxelMesh.isVoxelAt(Vector3.add(voxel.position, new Vector3(0, -1, 0)));

            if (isBlockFallable && !isBlockSupported) {
                ++countFalling;
            }

            const shouldReplaceBlock =
                (blockMeshParams.fallable === 'replace-fallable' && isBlockFallable) ||
                (blockMeshParams.fallable === 'replace-falling' && isBlockFallable && !isBlockSupported);

            if (shouldReplaceBlock) {
                block = atlasPalette.getBlock(voxelColour, nonFallableBlockCollection, faceVisibility, blockMeshParams.errorWeight);
            }

            if (AppRuntimeConstants.Get.GRASS_LIKE_BLOCKS.has(block.name)) {
                grassLikeBlocksBuffer.push({
                    hash: voxel.position.hash(),
                    voxelColour: voxelColour,
                    errWeight: blockMeshParams.errorWeight,
                    faceVisibility: faceVisibility,
                });
            }

            this._blocks.set(voxel.position.hash(), {
                voxel: voxel,
                blockInfo: block,
            });
            this._blocksUsed.add(block.name);
        }

        if (grassLikeBlocksBuffer.length > 0) {
            const nonGrassLikeBlockCollection = atlasPalette.createBlockCollection(Array.from(AppRuntimeConstants.Get.GRASS_LIKE_BLOCKS));
            for (let index=0; index < grassLikeBlocksBuffer.length; index++) {
                ProgressManager.Get.progress(taskHandle, index / grassLikeBlocksBuffer.length);
                const examined = grassLikeBlocksBuffer[index];
                const examinedBlock = this._blocks.get(examined.hash);
                ASSERT(examinedBlock, 'Missing examined block');

                const topBlockPosition = Vector3.add(examinedBlock.voxel.position, new Vector3(0, 1, 0));
                const topBlock = this._blocks.get(topBlockPosition.hash());
                if (topBlock !== undefined) {
                    if (!AppRuntimeConstants.Get.TRANSPARENT_BLOCKS.has(topBlock.blockInfo.name)) {
                        const block = atlasPalette.getBlock(examined.voxelColour, nonGrassLikeBlockCollection, examined.faceVisibility, examined.errWeight);
                        examinedBlock.blockInfo = block;
                        this._blocks.set(examined.hash, examinedBlock);
                        this._blocksUsed.add(block.name);
                    }
                }
            }
        }
        ProgressManager.Get.end(taskHandle);

        if (blockMeshParams.fallable === 'do-nothing' && countFalling > 0) {
            StatusHandler.warning(LOC('assign.falling_blocks', { count: countFalling }));
        }
    }

    // Face order: ['north', 'south', 'up', 'down', 'east', 'west']
    public getBlockLighting(position: Vector3) {
        // TODO: Shouldn't only use sunlight value, take max of either
        return [
            this._lighting.getMaxLightLevel(new Vector3(1, 0, 0).add(position)),
            this._lighting.getMaxLightLevel(new Vector3(-1, 0, 0).add(position)),
            this._lighting.getMaxLightLevel(new Vector3(0, 1, 0).add(position)),
            this._lighting.getMaxLightLevel(new Vector3(0, -1, 0).add(position)),
            this._lighting.getMaxLightLevel(new Vector3(0, 0, 1).add(position)),
            this._lighting.getMaxLightLevel(new Vector3(0, 0, -1).add(position)),
        ];
    }

    public setEmissiveBlock(pos: Vector3): boolean {
        const voxel = this._voxelMesh.getVoxelAt(pos);
        ASSERT(voxel !== undefined, 'Missing voxel');
        const minError = Infinity;
        let bestBlock: TAtlasBlock | undefined;
        AppRuntimeConstants.Get.EMISSIVE_BLOCKS.forEach((emissiveBlockName) => {
            const emissiveBlockData = this._atlas.getBlocks().get(emissiveBlockName);
            if (emissiveBlockData) {
                const error = RGBAUtil.squaredDistance(emissiveBlockData.colour, voxel.colour);
                if (error < minError) {
                    bestBlock = emissiveBlockData;
                }
            }
        });

        if (bestBlock !== undefined) {
            const blockIndex = 0; //this._voxelMesh.getVoxelIndex(pos);
            ASSERT(blockIndex !== undefined, 'Setting emissive block of block that doesn\'t exist');

            const block = this._blocks.get(pos.hash());
            ASSERT(block !== undefined);

            block.blockInfo = bestBlock;
            return true;
        }

        throw new AppError(LOC('assign.block_palette_missing_light_blocks'));
    }

    public getBlockAt(pos: Vector3): TOptional<Block> {
        return this._blocks.get(pos.hash());
    }

    public getBlocks(): Block[] {
        return Array.from(this._blocks.values());
    }

    public getBlockPalette() {
        return Array.from(this._blocksUsed);
    }

    /**
     * [2027-01-01] mmd-to-mcbuild 可编辑映射表：按方块统计用量与平均源色（写「方块映射报告」用）。
     * 返回按数量从多到少排序的数组；颜色是体素原始采样色（饱和度/抖动之前）的均值。
     */
    public getBlockUsage(): Array<{ name: string, count: number, colour: RGBA }> {
        const usage = new Map<string, { count: number, r: number, g: number, b: number }>();
        this._blocks.forEach((block) => {
            const name = block.blockInfo.name;
            let entry = usage.get(name);
            if (entry === undefined) {
                entry = { count: 0, r: 0, g: 0, b: 0 };
                usage.set(name, entry);
            }
            entry.count += 1;
            entry.r += block.voxel.colour.r;
            entry.g += block.voxel.colour.g;
            entry.b += block.voxel.colour.b;
        });
        const out: Array<{ name: string, count: number, colour: RGBA }> = [];
        usage.forEach((entry, name) => {
            out.push({
                name: name,
                count: entry.count,
                colour: { r: entry.r / entry.count, g: entry.g / entry.count, b: entry.b / entry.count, a: 1.0 },
            });
        });
        out.sort((a, b) => b.count - a.count);
        return out;
    }

    public getVoxelMesh() {
        ASSERT(this._voxelMesh !== undefined, 'Block mesh has no voxel mesh');
        return this._voxelMesh;
    }

    public getAtlas() {
        return this._atlas;
    }

    public isEmissiveBlock(block: Block) {
        return AppRuntimeConstants.Get.EMISSIVE_BLOCKS.has(block.blockInfo.name);
    }

    public isTransparentBlock(block: Block) {
        return AppRuntimeConstants.Get.TRANSPARENT_BLOCKS.has(block.blockInfo.name);
    }

    /*
    private _buffer?: TBlockMeshBufferDescription;
    public getBuffer(): TBlockMeshBufferDescription {
        //ASSERT(this._renderParams, 'Called BlockMesh.getBuffer() without setting render params');
        if (this._buffer === undefined) {
            this._buffer = BufferGenerator.fromBlockMesh(this);
            //this._recreateBuffer = false;
        }
        return this._buffer;
    }
    */

    private _bufferChunks: Array<TBlockMeshBufferDescription & { moreBlocksToBuffer: boolean, progress: number }> = [];
    public getChunkedBuffer(chunkIndex: number): TBlockMeshBufferDescription & { moreBlocksToBuffer: boolean, progress: number } {
        if (this._bufferChunks[chunkIndex] === undefined) {
            LOGF(`[BlockMesh]: getChunkedBuffer: ci: ${chunkIndex} not cached`);
            this._bufferChunks[chunkIndex] = ChunkedBufferGenerator.fromBlockMesh(this, chunkIndex);
        } else {
            LOGF(`[BlockMesh]: getChunkedBuffer: ci: ${chunkIndex} not cached`);
        }
        return this._bufferChunks[chunkIndex];
    }

    public getAllChunkedBuffers() {
        return this._bufferChunks;
    }
}
