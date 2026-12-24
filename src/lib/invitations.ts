import crypto from "crypto";
import { dbMultiSelect } from "./database/core.js";
import { logger } from "./logger.js";

/**
 * Generates a random invite code.
 * @returns {string} A random invite code.
 */
const generateInviteCode = (): string => {
    try{
        const inviteCode = crypto.randomBytes(16).toString('hex');
        return inviteCode;
    }catch(err){
        logger.error(`generateInviteCode - Error generating invite code: ${err}`);
        return "";
    }
}

/**
 * 
 * @param inviteCode - The invite code to be checked.
 * @param registeredId - A registration that may have the code already: its owner can try again with it.
 * @returns {Promise<boolean>} A promise that resolves to true if the invite code is available, or false if it is not.
 * 
 */
const validateInviteCode = async (inviteCode: string, registeredId: number = 0): Promise<boolean> => {
    if (inviteCode == "" || inviteCode == undefined) {return false};
    const result = await dbMultiSelect(["id"],"invitations","code = ? and (inviteeid is null or inviteeid = ?) and active = '1'",[inviteCode, registeredId], true);
    if (result.length > 0) {return true};
    return false;
}

export { generateInviteCode, validateInviteCode };