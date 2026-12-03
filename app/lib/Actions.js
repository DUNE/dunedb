const MUUID = require('uuid-mongodb');
const ObjectId = require('mongodb').ObjectId;

const Components = require('./Components');
const { db } = require('./db');
const dbLock = require('./dbLock');
const Forms = require('./Forms');
const permissions = require('./permissions');
const utils = require('./utils');

// Declare a dictionary of the possible dispositions in a 'Grounding Mesh Panel QA Inspection' action
// NOTE: this dictionary must match the same-named one found in '/static/formio/ComponentUUID.js'
var groundingMeshPanelDispositions = {
  conformant: 'Conformant',
  useAsIs: 'Use as-is',
  rework: 'Rework',
  repairAtFactory: 'Repair at Factory',
  reject: 'Reject',
}

// Declare lists of the 'shipment transport' and 'shipment reception' action type forms
const transport_typeFormIDs = ['AssembledAPAShipmentSignoffTransport', 'CEAdapterBoardShipmentTransport'];
const reception_typeFormIDs = ['APAFrameShipmentReception', 'AssembledAPAShipmentReception', 'CEAdapterBoardShipmentReception', 'DWAComponentShipmentReception', 'GeometryBoardShipmentReception', 'GroundingMeshPanelShipmentReception', 'InstallationHardwareShipmentReception', 'MultiTypePopulatedBoardShipmentReception'];

// Declare lists of the 'geometry board installation' and 'any component installation' action type forms
const boardInstallation_typeFormIDs = ['XLayerBoardInstallation', 'VLayerBoardInstallation', 'ULayerBoardInstallation', 'GLayerBoardInstallation'];
const installation_typeFormIDs = ['XLayerBoardInstallation', 'VLayerBoardInstallation', 'ULayerBoardInstallation', 'GLayerBoardInstallation', 'FramePrepGroundingMeshPanelInstallation'];

// Declare lists of the 'winding' and 'soldering' action type forms
const winding_typeFormIDs = ['XLayerWinding', 'VLayerWinding', 'ULayerWinding', 'GLayerWinding'];
const soldering_typeFormIDs = ['XLayerSoldering', 'VLayerSoldering', 'ULayerSoldering', 'GLayerSoldering'];


/// Save a new or edited action record
async function save(input, req) {
  // Check that the user has permission to perform (and re-perform) actions
  if (!permissions.hasPermission(req, 'actions:perform')) throw new Error(`Actions::save() - you do not have permission [actions:perform] to perform actions!`);

  // Check that the minimum required action information has been provided:
  //   - the action type form ID
  //   - the UUID of the component on which the action has been performed
  //   - user-provided data (may be empty of content, but must still exist)
  //   - the submitting user's profile information
  if (!(input instanceof Object)) throw new Error(`Actions::save() - the 'input' object has not been specified!`);
  if (!input.hasOwnProperty('typeFormId')) throw new Error(`Actions::save() - the 'input.typeFormId' has not been specified!`);
  if (!input.hasOwnProperty('componentUuid')) throw new Error(`Actions::save() - the 'input.componentUuid' has not been specified!`);
  if (!input.hasOwnProperty('data')) throw new Error(`Actions::save() - the 'input.data' has not been specified!`);
  if (!(req instanceof Object)) throw new Error(`Components::save() - the 'req' object has not been specified!`);
  if (!req.hasOwnProperty('user')) throw new Error(`Components::save() - the 'req.user' has not been specified!`);

  // Check that there is an existing type form corresponding to the the provided type form ID, and that the type form is not currently 'trashed'
  const typeFormsList = await Forms.list('actionForms');
  const typeForm = typeFormsList[input.typeFormId];

  if (!typeForm) throw new Error(`Actions:save() - the specified 'input.typeFormId' (${input.typeFormId}) does not match a known action type form!`);
  if (typeForm.tags.includes('Trash')) throw new Error(`Actions:save() - the specified action type form (${input.typeFormId}) is currently trashed, and cannot be used!`);

  // If the action is being 'completed', perform various type-dependent sanity and/or integrity checks 
  if (input.data.actionComplete) {
    if (input.typeFormId === 'FramePrepGroundingMeshPanelInstallation') {
      // Check that all referenced grounding mesh panels have had a 'QA Inspection' action performed on them, and that all such actions have a disposition of either 'Use as Is' or 'Conformant'
      for (let s of ['A', 'B']) {
        for (let i = 1; i < 11; i++) {
          if (input.data[`side${s}MeshPanel${i}Uuid`] !== '') {
            let match_condition = {
              typeFormId: 'GroundingMeshPanelQAInspection',
              componentUuid: input.data[`side${s}MeshPanel${i}Uuid`]
            }

            const actions = await list(match_condition);

            if (actions.length > 0) {
              const action = await retrieve(actions[0].actionId);

              if ((action.data.disposition !== 'useAsIs') && (action.data.disposition !== 'conformant')) {
                throw new Error(`Actions:save() - Side ${s} Panel ${i}: the 'QA Inspection' action's disposition is '${groundingMeshPanelDispositions[action.data.disposition]}'!`);
              }
            } else {
              throw new Error(`Actions:save() - Side ${s} Panel ${i}: a 'QA Inspection' action has not been performed!`);
            }
          } else {
            throw new Error(`Actions:save() - Side ${s} Panel ${i}: a component UUID has not been entered!`);
          }
        }
      }

      // Check that the person submitting the action as completed is the same as the person who performed the QA signoff
      if (req.user.displayName !== (Object.assign({}, utils.dictionary_dBandFramePrep_current, utils.dictionary_dBandFramePrep_former))[input.data.meshPanelQCBy]) {
        throw new Error(`Actions:save() - the current user (${req.user.displayName}) is attempting to sign off and complete this action on behalf of someone else (${(Object.assign({}, utils.dictionary_dBandFramePrep_current, utils.dictionary_dBandFramePrep_former))[input.data.meshPanelQCBy]}) - this is not permitted!`);
      }
    } else if (boardInstallation_typeFormIDs.includes(input.typeFormId)) {
      // Check that all referenced geometry boards are currently available for use (either having never been rejected, or having been rejected but then remediated)
      for (let [i, board] of input.data.headBoardsA.entries()) {
        if (board.boardUuid !== '') {
          let match_condition = {
            typeFormId: 'GeometryBoardRejection',
            componentUuid: board.boardUuid
          }

          const actions = await list(match_condition);

          if (actions.length > 0) {
            const action = await retrieve(actions[0].actionId);

            if ((action.data.disposition !== 'useAsIs') && (action.data.disposition !== 'remediated')) {
              throw new Error(`Actions:save() - Head Board on Side A at Position ${i + 1}: currently indicated as 'rejected'!`);
            }
          }
        } else {
          throw new Error(`Actions:save() - Head Board on Side A at Position ${i + 1}: a component UUID has not been entered!`);
        }
      }

      for (let [i, board] of input.data.headBoardsB.entries()) {
        if (board.boardUuid !== '') {
          let match_condition = {
            typeFormId: 'GeometryBoardRejection',
            componentUuid: board.boardUuid
          }

          const actions = await list(match_condition);

          if (actions.length > 0) {
            const action = await retrieve(actions[0].actionId);

            if ((action.data.disposition !== 'useAsIs') && (action.data.disposition !== 'remediated')) {
              throw new Error(`Actions:save() - Head Board on Side B at Position ${i + 1}: currently indicated as 'rejected'!`);
            }
          }
        } else {
          throw new Error(`Actions:save() - Head Board on Side B at Position ${i + 1}: a component UUID has not been entered!`);
        }
      }

      for (let [i, board] of input.data.footBoards.entries()) {
        if (board.boardUuid !== '') {
          let match_condition = {
            typeFormId: 'GeometryBoardRejection',
            componentUuid: board.boardUuid
          }

          const actions = await list(match_condition);

          if (actions.length > 0) {
            const action = await retrieve(actions[0].actionId);

            if ((action.data.disposition !== 'useAsIs') && (action.data.disposition !== 'remediated')) {
              throw new Error(`Actions:save() - Foot Board at Position ${i + 1}: currently indicated as 'rejected'!`);
            }
          }
        } else {
          throw new Error(`Actions:save() - Foot Board at Position ${i + 1}: a component UUID has not been entered!`);
        }
      }

      if (input.data.sideBoardsHSB) {
        for (let [i, board] of input.data.sideBoardsHSB.entries()) {
          if (board.boardUuid !== '') {
            let match_condition = {
              typeFormId: 'GeometryBoardRejection',
              componentUuid: board.boardUuid
            }

            const actions = await list(match_condition);

            if (actions.length > 0) {
              const action = await retrieve(actions[0].actionId);

              if ((action.data.disposition !== 'useAsIs') && (action.data.disposition !== 'remediated')) {
                throw new Error(`Actions:save() - Side Board on HSB at Position ${i + 1}: currently indicated as 'rejected'!`);
              }
            }
          } else {
            throw new Error(`Actions:save() - Side Board on HSB at Position ${i + 1}: a component UUID has not been entered!`);
          }
        }
      }

      if (input.data.sideBoardsLSB) {
        for (let [i, board] of input.data.sideBoardsLSB.entries()) {
          if (board.boardUuid !== '') {
            let match_condition = {
              typeFormId: 'GeometryBoardRejection',
              componentUuid: board.boardUuid
            }

            const actions = await list(match_condition);

            if (actions.length > 0) {
              const action = await retrieve(actions[0].actionId);

              if ((action.data.disposition !== 'useAsIs') && (action.data.disposition !== 'remediated')) {
                throw new Error(`Actions:save() - Side Board on LSB at Position ${i + 1}: currently indicated as 'rejected'!`);
              }
            }
          } else {
            throw new Error(`Actions:save() - Side Board on LSB at Position ${i + 1}: a component UUID has not been entered!`);
          }
        }
      }
    } else if (winding_typeFormIDs.includes(input.typeFormId)) {
      // Check that all referenced wire bobbins have a mean break strength >= 24.0 N
      for (let bobbin of input.data.bobbinGrid) {
        const component = await Components.retrieve(bobbin.bobbinUuid);

        if (component.data.meanBreakStrength < 24.0) {
          throw new Error(`Actions:save() - Wire Bobbin with UUID = ${bobbin.bobbinUuid}: the mean break strength is ${component.data.meanBreakStrength} N (< 24.0)!`);
        }
      }
    } else if (input.typeFormId === 'SingleLayerTensionMeasurements') {
      // Check that there are actually some tension measurement data in the action submission
      // This is to stop users from performing and 'completing' a blank action in order to skip ahead in workflows (without needing to have 'required' fields in the type form)
      if ((input.data.measuredTensions_sideA.length === 0) && (input.data.measuredTensions_sideB.length === 0)) {
        throw new Error(`Actions:save() - you are attempting to complete this action, but it does not contain any tension measurements ... please uncheck the 'Action Complete' box to submit!`);
      }
    } else if (input.typeFormId === 'SingleLayerQAChecks') {
      // Check that the person submitting the action as completed is the same as the person who performed the QA signoff
      if ((req.user.displayName !== (Object.assign({}, utils.dictionary_apaFactoryLeads_current, utils.dictionary_apaFactoryLeads_former))[input.data.personSigningOff])) {
        throw new Error(`Actions:save() - the current user (${req.user.displayName}) is attempting to sign off and complete this action on behalf of someone else (${(Object.assign({}, utils.dictionary_apaFactoryLeads_current, utils.dictionary_apaFactoryLeads_former))[input.data.personSigningOff]}) - this is not permitted!`);
      }
    } else if (input.typeFormId === 'CompletedAPAQAChecklist') {
      // Check that an FDHD Technical Coordinator has actually signed off on the action ...
      // ... and also that the FDHD Technical Coordinator is the person who is actually submitting it as completed
      if (input.data.fdhdTechCoordSigningOff === '') {
        throw new Error(`Actions:save() - the current user (${req.user.displayName}) is attempting to complete this action without a signoff from the FDHD Technical Coordinator - this is not permitted!`);
      } else {
        if (req.user.displayName !== (Object.assign({}, utils.dictionary_fdhdTechCoordSignoff_current, utils.dictionary_fdhdTechCoordSignoff_former))[input.data.fdhdTechCoordSigningOff]) {
          throw new Error(`Actions:save() - the current user (${req.user.displayName}) is attempting to sign off and complete this action on behalf of someone else (${(Object.assign({}, utils.dictionary_fdhdTechCoordSignoff_current, utils.dictionary_fdhdTechCoordSignoff_former))[input.data.fdhdTechCoordSigningOff]}) - this is not permitted!`);
        }
      }
    }
  }

  // Check if a record with the same action ID as the specified one already exists
  // If so (i.e. the returned object is not 'null'), this indicates that we are editing an existing action, and if not (the returned object is 'null'), this is a new action
  let oldRecord = (input.actionId) ? await retrieve(input.actionId) : null;

  // Set up a new record object, and immediately add information, either directly or inherited from the 'input' object
  let newRecord = {};

  newRecord.recordType = 'action';
  newRecord.recordDate = new Date();
  newRecord.recordVersion = (oldRecord === null) ? 1 : parseInt(oldRecord.recordVersion) + 1;
  newRecord.typeFormId = typeForm.typeFormId;
  newRecord.typeFormName = typeForm.typeFormName;
  newRecord.actionId = new ObjectId(input.actionId);
  newRecord.componentUuid = MUUID.from(input.componentUuid);

  const componentRecord = await Components.retrieve(newRecord.componentUuid);

  if (componentRecord) {
    newRecord.componentName = componentRecord.data.componentName;
    newRecord.componentTypeFormId = componentRecord.typeFormId;
    newRecord.componentTypeFormName = componentRecord.typeFormName;
  } else {
    newRecord.componentName = '[no component record found!]';
    newRecord.componentTypeFormId = '[no component record found!]';
    newRecord.componentTypeFormName = '[no component record found!]';
  }

  if (input.workflowId) newRecord.workflowId = input.workflowId;

  newRecord.userId = req.user.user_id;
  newRecord.userName = req.user.displayName;
  newRecord.userEmail = req.user.emails[0].value;

  newRecord.data = input.data;

  if (input.images) newRecord.images = input.images;

  // Winding and soldering actions each always contain an array of replaced wires or bad solder joints respectively ...
  // ... however, depending on the specific action, this array may not itself contain any information (i.e. there were no replaced wires or bad solders)
  // However, Formio does not allow an empty array - instead, it creates an array with one entry, which is itself full of empty strings
  // This is incorrect but unavoidable behaviour, since if there are no replaced wires or bad solders, the array should indeed be empty ...
  // ... so for these types of action, if the array contains a single entry of empty strings, reset the array to be empty (NOT NULL!) 
  if (winding_typeFormIDs.includes(newRecord.typeFormId)) {
    if (newRecord.data.replacedWires.length === 1) {
      if ((newRecord.data.replacedWires[0].side === '') && (newRecord.data.replacedWires[0].boardLocation === '')) {
        newRecord.data.replacedWires = [];
      }
    }
  }

  if (soldering_typeFormIDs.includes(newRecord.typeFormId)) {
    if (newRecord.data.badSolderJoints.length === 1) {
      if ((newRecord.data.badSolderJoints[0].side === '') && (newRecord.data.badSolderJoints[0].boardLocation === '')) {
        newRecord.data.badSolderJoints = [];
      }
    }
  }

  // Geometry board or grounding mesh panel installation actions should not have any duplicated UUIDs, so check for if this has occurred
  // This is best done by first storing all of the UUIDs in an array, and then using Javascript's 'Set' functionality to check for duplicates (a 'Set' can only contain unique entries) ...
  // ... so if the array contains duplicates, then a 'Set' created from the array will have a different length to the array (since any duplicates will have been removed)
  if (installation_typeFormIDs.includes(newRecord.typeFormId)) {
    if (newRecord.typeFormId === 'FramePrepGroundingMeshPanelInstallation') {
      let arr_meshUuidsSideA = [];
      let arr_meshUuidsSideB = [];

      for (let i = 1; i < 11; i++) {
        if (newRecord.data[`sideAMeshPanel${i}Uuid`] !== '') { arr_meshUuidsSideA.push(newRecord.data[`sideAMeshPanel${i}Uuid`]); }
        if (newRecord.data[`sideBMeshPanel${i}Uuid`] !== '') { arr_meshUuidsSideB.push(newRecord.data[`sideBMeshPanel${i}Uuid`]); }
      }

      const set_meshUuidsSideA = new Set(arr_meshUuidsSideA);
      const set_meshUuidsSideB = new Set(arr_meshUuidsSideB);

      if (set_meshUuidsSideA.size !== arr_meshUuidsSideA.length) {
        throw new Error(`Actions:save() - there are ${arr_meshUuidsSideA.length - set_meshUuidsSideA.size} duplicated UUIDs on Side A!`);
      }

      if (set_meshUuidsSideB.size !== arr_meshUuidsSideB.length) {
        throw new Error(`Actions:save() - there are ${arr_meshUuidsSideB.length - set_meshUuidsSideB.size} duplicated UUIDs on Side B!`);
      }
    } else {
      let arr_boardUuidsHeadA = [];
      let arr_boardUuidsHeadB = [];
      let arr_boardUuidsFoot = [];

      for (let i = 0; i < 10; i++) {
        if (newRecord.data.headBoardsA[i].boardUuid !== '') { arr_boardUuidsHeadA.push(newRecord.data.headBoardsA[i].boardUuid); }
        if (newRecord.data.headBoardsB[i].boardUuid !== '') { arr_boardUuidsHeadB.push(newRecord.data.headBoardsB[i].boardUuid); }
        if (newRecord.data.footBoards[i].boardUuid !== '') { arr_boardUuidsFoot.push(newRecord.data.footBoards[i].boardUuid); }
      }

      const set_boardUuidsHeadA = new Set(arr_boardUuidsHeadA);
      const set_boardUuidsHeadB = new Set(arr_boardUuidsHeadB);
      const set_boardUuidsFoot = new Set(arr_boardUuidsFoot);

      if (set_boardUuidsHeadA.size !== arr_boardUuidsHeadA.length) {
        throw new Error(`Actions:save() - there are ${arr_boardUuidsHeadA.length - set_boardUuidsHeadA.size} duplicated UUIDs in the Side A Head Boards!`);
      }

      if (set_boardUuidsHeadB.size !== arr_boardUuidsHeadB.length) {
        throw new Error(`Actions:save() - there are ${arr_boardUuidsHeadB.length - set_boardUuidsHeadB.size} duplicated UUIDs in the Side B Head Boards!`);
      }

      if (set_boardUuidsFoot.size !== arr_boardUuidsFoot.length) {
        throw new Error(`Actions:save() - there are ${arr_boardUuidsFoot.length - set_boardUuidsFoot.size} duplicated UUIDs in the Foot Boards!`);
      }

      if ((newRecord.typeFormId === 'VLayerBoardInstallation') || (newRecord.typeFormId === 'ULayerBoardInstallation')) {
        let arr_boardUuidsSideHSB = [];
        let arr_boardUuidsSideLSB = [];

        for (let i = 0; i < 21; i++) {
          if (newRecord.data.sideBoardsHSB[i].boardUuid !== '') { arr_boardUuidsSideHSB.push(newRecord.data.sideBoardsHSB[i].boardUuid); }
          if (newRecord.data.sideBoardsLSB[i].boardUuid !== '') { arr_boardUuidsSideLSB.push(newRecord.data.sideBoardsLSB[i].boardUuid); }
        }

        const set_boardUuidsSideHSB = new Set(arr_boardUuidsSideHSB);
        const set_boardUuidsSideLSB = new Set(arr_boardUuidsSideLSB);

        if (set_boardUuidsSideHSB.size !== arr_boardUuidsSideHSB.length) {
          throw new Error(`Actions:save() - there are ${arr_boardUuidsSideHSB.length - set_boardUuidsSideHSB.size} duplicated UUIDs in the HSB Side Boards!`);
        }

        if (set_boardUuidsSideLSB.size !== arr_boardUuidsSideLSB.length) {
          throw new Error(`Actions:save() - there are ${arr_boardUuidsSideLSB.length - set_boardUuidsSideLSB.size} duplicated UUIDs in the LSB Side Boards!`);
        }
      }
    }
  }

  // NCR actions each always contain (4) arrays of damaged, misplaced, missing and shorted wires ...
  // ... however, depending on the specific user input, any number of them may not contain any information
  // Formio doesn't like this, and can sometimes write a partial (single) non-empty entry to any unused array ... which can lead to the APA Executive Summary not being created correctly
  // For these types of action, check if each array contains a single partial entry, and if so replace it with a correct and complete one
  const correctedEntry = {
    wireLayer: '',
    readoutChannel: null,
    headBoardAndPad: '',
    coldElectronicsChannel: '',
    textField: '',
    offlineChannel: '',
    endPointsForMissingSegments: '',
  };

  if (newRecord.typeFormId === 'NonConformanceReport') {
    if (newRecord.data.damagedWireGrid.length === 1) {
      if (!newRecord.data.damagedWireGrid[0].hasOwnProperty('wireLayer')) {
        newRecord.data.damagedWireGrid[0] = correctedEntry;
      }
    }

    if (newRecord.data.misplacedGrid.length === 1) {
      if (!newRecord.data.misplacedGrid[0].hasOwnProperty('wireLayer')) {
        newRecord.data.misplacedGrid[0] = correctedEntry;
      }
    }

    if (newRecord.data.dataGrid.length === 1) {
      if (!newRecord.data.dataGrid[0].hasOwnProperty('wireLayer')) {
        newRecord.data.dataGrid[0] = correctedEntry;
      }
    }

    if (newRecord.data.shortedGrid.length === 1) {
      if (!newRecord.data.shortedGrid[0].hasOwnProperty('wireLayer')) {
        newRecord.data.shortedGrid[0] = correctedEntry;
      }
    }
  }

  // Insert the new record into the 'actions' records collection, and throw an error if the insertion fails
  let _lock = await dbLock(`saveAction_${newRecord.actionId}`, 1000);

  const result = await db.collection('actions')
    .insertOne(newRecord);

  _lock.release();

  if (!result.acknowledged) throw new Error(`Actions::save() - failed to insert a new action record into the database!`);

  // Once the action record has been successfully saved, deal with the locations of any related components
  // - for shipment transport actions, update the location of each individual sub-component (as well as the shipment itself) to be 'In Transit'
  // - for shipment or batch reception actions, update the location of each individual sub-component (as well as the shipment itself) to match where and when it was received
  // - for geometry board and grounding mesh panel installation actions, update the location of each component referenced in the action to be 'Installed on APA' 
  // - for 'Geometry Board Rejection' actions ...
  //   ... where the rejection disposition is 'Rejected', update the board's location to indicate as such
  //   ... where the rejection disposition is something other than 'Rejected', update the board's location to match where and when the action was performed
  // - for some (but not all) other actions performed on geometry boards, update the board's location to match where and when the action was performed
  // - for some (but not all) actions performed on grounding mesh panels, update the mesh's location to match where and when the action was performed
  // In all cases, if successful, the updating function returns 'result = 1' in all cases, but we don't actually use this value anywhere
  if (transport_typeFormIDs.includes(newRecord.typeFormId)) {
    const result = await Components.updateLocations_inShipment(newRecord.componentUuid, 'in_transit', (new Date()).toISOString().slice(0, 10));
  } else if (reception_typeFormIDs.includes(newRecord.typeFormId)) {
    const result = await Components.updateLocations_inShipment(newRecord.componentUuid, newRecord.data.receptionLocation, (newRecord.data.receptionDate).toString().slice(0, 10));
  } else if (installation_typeFormIDs.includes(newRecord.typeFormId)) {
    if (newRecord.typeFormId === 'FramePrepGroundingMeshPanelInstallation') {
      let result = null;

      for (let i = 1; i < 11; i++) {
        result = await Components.updateLocation(newRecord.data[`sideAMeshPanel${i}Uuid`], 'installed_on_APA', (new Date()).toISOString().slice(0, 10), newRecord.componentUuid);
        result = await Components.updateLocation(newRecord.data[`sideBMeshPanel${i}Uuid`], 'installed_on_APA', (new Date()).toISOString().slice(0, 10), newRecord.componentUuid);
      }
    } else {
      for (const board of newRecord.data.headBoardsA) {
        if (board.boardUuid !== '') {
          const result = await Components.updateLocation(board.boardUuid, 'installed_on_APA', (new Date()).toISOString().slice(0, 10), newRecord.componentUuid);
        }
      }

      for (const board of newRecord.data.headBoardsB) {
        if (board.boardUuid !== '') {
          const result = await Components.updateLocation(board.boardUuid, 'installed_on_APA', (new Date()).toISOString().slice(0, 10), newRecord.componentUuid);
        }
      }

      for (const board of newRecord.data.footBoards) {
        if (board.boardUuid !== '') {
          const result = await Components.updateLocation(board.boardUuid, 'installed_on_APA', (new Date()).toISOString().slice(0, 10), newRecord.componentUuid);
        }
      }

      if (newRecord.data.sideBoardsHSB) {
        for (const board of newRecord.data.sideBoardsHSB) {
          if (board.boardUuid !== '') {
            const result = await Components.updateLocation(board.boardUuid, 'installed_on_APA', (new Date()).toISOString().slice(0, 10), newRecord.componentUuid);
          }
        }

        for (const board of newRecord.data.sideBoardsLSB) {
          if (board.boardUuid !== '') {
            const result = await Components.updateLocation(board.boardUuid, 'installed_on_APA', (new Date()).toISOString().slice(0, 10), newRecord.componentUuid);
          }
        }
      }
    }
  } else if (newRecord.typeFormId === 'GeometryBoardVisualInspection') {
    const result = await Components.updateLocation(newRecord.componentUuid, 'lancaster', (new Date()).toISOString().slice(0, 10), '');
  } else if (newRecord.typeFormId === 'GeometryBoardRejection') {
    const rejectionLocation = utils.dictionary_locations[newRecord.data.boardRejectionLocation];

    if (newRecord.data.disposition === 'rejected') {
      let rejectionReason = '';

      if (newRecord.data.reasonForRejectionFromInventory.step) { rejectionReason = 'Step Failure' }
      else if (newRecord.data.reasonForRejectionFromInventory.solderMaskScratch) { rejectionReason = 'Solder Mask Scratch' }
      else if (newRecord.data.reasonForRejectionFromInventory.scratchInCopperTrace) { rejectionReason = 'Copper Trace Scratch' }
      else if (newRecord.data.reasonForRejectionFromInventory.brokenTooth) { rejectionReason = 'Broken Tooth' }
      else if (newRecord.data.reasonForRejectionFromInventory.delaminationOfLayers) { rejectionReason = 'Delamination of Layers' }
      else if (newRecord.data.reasonForRejectionFromInventory.bentPins) { rejectionReason = 'Bent Pins' }
      else if (newRecord.data.reasonForRejectionFromInventory.epoxyOnSolderPadsOrToothStrip) { rejectionReason = 'Misplaced Epoxy' }
      else if (newRecord.data.reasonForRejectionFromInventory.toothStripNotProperlyAttached) { rejectionReason = 'Misattached Tooth Strip' }
      else if (newRecord.data.reasonForRejectionFromInventory.qrCodeIssue) { rejectionReason = 'QR Code Issue' }
      else if (newRecord.data.reasonForRejectionFromInventory.installationCausedDamage) { rejectionReason = 'Installation Damage' }
      else if (newRecord.data.reasonForRejectionFromInventory.removedFromApa) { rejectionReason = 'Removed from APA' }
      else if (newRecord.data.reasonForRejectionFromInventory.other) { rejectionReason = 'Unspecified Reason' }

      if (rejectionReason === 'Removed from APA') {
        const result = await Components.updateLocation_geoBoardRemoval(newRecord.componentUuid, 'rejected', (new Date()).toISOString().slice(0, 10), `[${rejectionLocation} - ${rejectionReason}]`);
      } else {
        const result = await Components.updateLocation(newRecord.componentUuid, 'rejected', (new Date()).toISOString().slice(0, 10), `[${rejectionLocation} - ${rejectionReason}]`);
      }
    } else {
      const result = await Components.updateLocation(newRecord.componentUuid, newRecord.data.boardRejectionLocation, (new Date()).toISOString().slice(0, 10), '');
    }
  } else if (newRecord.typeFormId === 'GeometryBoardToothStripAttachment') {
    const result = await Components.updateLocation(newRecord.componentUuid, newRecord.data.locationWorkPerformed, (new Date()).toISOString().slice(0, 10), '');
  } else if (['GroundingMeshPanelEpoxyApplication', 'GroundingMeshPanelFinalInspection', 'GroundingMeshPanelReceiptInspection'].includes(newRecord.typeFormId)) {
    const result = await Components.updateLocation(newRecord.componentUuid, newRecord.data.location, newRecord.data.date.slice(0, 10), '');
  }

  // If the insertion and post-insertion changes are all successful, return the record's action ID as confirmation
  return newRecord.actionId;
}


/// Add one or more base64-encoded strings, each one representing a single image, to a specified action record
async function addImageStrings(actionId, imageStringsArray, imageType) {
  // Set up the DB query match condition to be that a record's action ID must match the specified one
  let match_condition = { actionId };

  if (typeof actionId === 'object' && !(actionId instanceof ObjectId)) match_condition = actionId;

  match_condition.actionId = new ObjectId(match_condition.actionId);

  let result = null;

  if (imageType === 'shocklogger') {
    // Use the MongoDB '$set' operator to populate the 'data.shockloggerPlots' field in the action record with the new image (overwriting any existing data), and throw an error if the edit fails
    result = await db.collection('actions')
      .findOneAndUpdate(
        match_condition,
        {
          $set: { 'data.shocklogPlotsImage': imageStringsArray[0] }
        },
        {
          sort: { 'recordVersion': -1 },
          returnNewDocument: true,
          includeResultMetadata: true,
        },
      );
  } else if (imageType === 'general') {
    // Use the MongoDB '$push' operator to append all provided images to the 'images' array in the action record, and throw an error if the edit fails
    result = await db.collection('actions')
      .findOneAndUpdate(
        match_condition,
        {
          $push: { 'images': { $each: imageStringsArray } }
        },
        {
          sort: { 'recordVersion': -1 },
          returnNewDocument: true,
          includeResultMetadata: true,
        },
      );
  }

  if (result.ok === 0) throw new Error(`Actions::addImageStrings() - failed to update the action record!`);

  // If the edit is successful, return the record's action ID as confirmation
  return actionId;
}


/// Remove an image from an action record
async function removeImageString(actionId, imageNumber) {
  // Retrieve the action record, and then the string corresponding to the image
  const action = await retrieve(actionId);
  const imageString = action.images[imageNumber - 1];

  // Set up the DB query match condition to be that a record's action ID must match the specified one
  let match_condition = { actionId };

  if (typeof actionId === 'object' && !(actionId instanceof ObjectId)) match_condition = actionId;

  match_condition.actionId = new ObjectId(match_condition.actionId);

  // Use the MongoDB '$pull' operator to remove the images' array entry which has a value matching the image string, and throw an error if the edit fails
  const result = await db.collection('actions')
    .findOneAndUpdate(
      match_condition,
      {
        $pull: { 'images': imageString }
      },
      {
        sort: { 'recordVersion': -1 },
        returnNewDocument: true,
        includeResultMetadata: true,
      },
    );

  if (result.ok === 0) throw new Error(`Actions::removeImageString() - failed to update the action record!`);

  // If the edit is successful, return the record's action ID as confirmation
  return actionId;
}


/// Retrieve a single version of an action record (either the most recent, or a specified one)
async function retrieve(actionId, projection) {
  // Set up the DB query match condition to be that a record's action ID must match the specified one, and throw an error if no action ID has been specified
  let match_condition = { actionId };

  if (typeof actionId === 'object' && !(actionId instanceof ObjectId)) match_condition = actionId;

  if (!match_condition.actionId) throw new Error(`Actions::retrieve(): the 'actionId' has not been specified!`);

  match_condition.actionId = new ObjectId(match_condition.actionId);

  // Set up any additional options that have been specified via the 'projection' argument
  let options = {};

  if (projection) options.projection = projection;

  // Query the 'actions' records collection for records matching the match condition and additional options
  // Then sort any matching records such that the most recent version is first in the list
  let records = await db.collection('actions')
    .find(match_condition, options)
    .sort({ 'recordVersion': -1 })
    .toArray();

  // If there is at least one matching record ...
  if (records.length > 0) {
    // Convert the 'componentUuid' of the first matching record from binary to string format, for better readability and consistent display
    records[0].componentUuid = MUUID.from(records[0].componentUuid).toString();

    // Return the first matching record
    return records[0];
  }

  // If there are no matching records (i.e. the whole of the 'if' statement above is skipped), simply return 'null'
  return null;
}


/// Retrieve all versions of an action record
async function versions(actionId) {
  // Set up the DB query match condition to be that a record's action ID must match the specified one, and throw an error if no action ID has been specified
  let match_condition = { actionId };

  if (typeof actionId === 'object' && !(actionId instanceof ObjectId)) match_condition = actionId;

  if (!match_condition.actionId) throw new Error(`Actions::versions(): the 'actionId' has not been specified!`);

  match_condition.actionId = new ObjectId(match_condition.actionId);

  // Query the 'actions' records collection for records matching the match condition
  // Then sort any matching records such that the most recent version is first in the list
  let records = await db.collection('actions')
    .find(match_condition)
    .sort({ 'recordVersion': -1 })
    .toArray();

  // Convert the 'componentUuid' of each matching record from binary to string format, for better readability and consistent display
  for (let record of records) {
    record.componentUuid = MUUID.from(record.componentUuid).toString();
  }

  // Return the entire list of matching records
  return records;
}


/// Retrieve a list of action records matching a specified condition
async function list(match_condition) {
  let aggregation_stages = [];

  // The passed match condition will usually contain an action type form ID ... set it as the first aggregation stage
  // If the matching condition also contains a (string format) component UUID, convert it to binary format
  if (match_condition) {
    if (match_condition.componentUuid) match_condition.componentUuid = MUUID.from(match_condition.componentUuid);

    aggregation_stages.push({ $match: match_condition });
  }

  // Keep only the minimal required fields from each record for subsequent aggregation stages (this reduces memory usage)
  aggregation_stages.push({
    $project: {
      recordDate: true,
      recordVersion: true,
      actionId: true,
      typeFormId: true,
      typeFormName: true,
      componentUuid: true,
      componentName: true,
      workflowId: true,
      data: true,
    }
  })

  // Select only the latest version of each record
  // First sort the matching records by the record version ... highest first
  // Then group the records by the action ID (i.e. each group contains all versions of the same action), and select only the first (highest version number) entry in each group
  // Finally, set which fields in the first record are to be returned for use in subsequent aggregation stages
  aggregation_stages.push({ $sort: { 'recordVersion': -1 } });
  aggregation_stages.push({
    $group: {
      _id: { actionId: '$actionId' },
      recordDate: { '$first': '$recordDate' },
      actionId: { '$first': '$actionId' },
      typeFormId: { '$first': '$typeFormId' },
      typeFormName: { '$first': '$typeFormName' },
      componentUuid: { '$first': '$componentUuid' },
      componentName: { '$first': '$componentName' },
      workflowId: { '$first': '$workflowId' },
      data: { '$first': '$data' },
    },
  });

  // Re-sort the records by record date ... most recent first
  aggregation_stages.push({ $sort: { recordDate: -1 } });

  // Limit the number of returned records to something reasonable ... this will be further reduced later on, but only after the optional filter on component type form ID has been applied if needed
  aggregation_stages.push({ $limit: 1000 });

  // Query the 'actions' records collection using the aggregation stages defined above
  let records = await db.collection('actions')
    .aggregate(aggregation_stages)
    .toArray();

  // Return a limited slice of the matching records
  return records.slice(0, 200);
}


/// Get a list of geometry board rejection counts across all [board part number, rejection location] combinations
/// This function does not take any user-specified arguments
async function boardRejectionCounts_byPartNumberAndLocation() {
  let aggregation_stages = [];

  // Match against the component type form ID and location to get records of all 'Geometry Board' components with a current location of 'rejected'
  aggregation_stages.push({
    $match: {
      'typeFormId': 'GeometryBoard',
      'location': 'rejected',
    }
  });

  // Select only the latest version of each record
  // First sort the matching records by record version ... highest first
  // Then group the records by the component UUID (i.e. each group contains all versions of the same component), and select only the first (highest version number) entry in each group
  // Finally, set which fields in the first record are to be returned for use in subsequent aggregation stages
  aggregation_stages.push({ $sort: { 'recordVersion': -1 } });
  aggregation_stages.push({
    $group: {
      _id: { componentUuid: '$componentUuid' },
      componentUuid: { '$first': '$componentUuid' },
      partNumber: { '$first': '$data.partNumber' },
      rejectionDetail: { '$first': '$locationDetail' },
    },
  });

  // Query the 'components' records collection using the aggregation stages defined above
  let records = await db.collection('components')
    .aggregate(aggregation_stages)
    .toArray();

  // Set up arrays of the possible board rejection locations (taken from the 'Geometry Board Rejection' action type form) ...
  // ... and the geometry board part numbers (taken from the 'Search for Geometry Boards by Location or Part Number' interface page .pug code) ...
  // ... and an empty array of zeroes, each of which represents a single [location, part number] combination ... i.e. [0] = ['cambridge', '8760051'], [1] = ['cambridge', '8760054'], etc.
  const rejectionLocations = ['cambridge', 'chicago', 'daresbury', 'lancaster', 'manchester', 'sheffield', 'sussex', 'williamAndMary'];
  const boardPartNumbers = [
    '8760051', '8760054', '8760062', '8760113', '8760038', '8760040', '8760042', '8760044', '8760057', '8760059',
    '8760111', '8760024', '8760026', '8760030', '8760036', '8760107', '8760028', '8760032', '8760034', '8760109',
    '8760119', '8760115', '8760123', '8760122', '8760121', '8760120', '8760104', '8760116', '8760108'
  ];

  let rejectionCounts_array = Array(rejectionLocations.length * boardPartNumbers.length).fill(0);

  // For each previously found 'Geometry Board' component ...
  for (const board of records) {
    // Extract the rejection location from the board's 'rejectionDetail' string
    const rejectionLocation_stringValue = board.rejectionDetail.split(' - ')[0].substring(1);
    const rejectionLocation = Object.keys(utils.dictionary_locations).find(key => utils.dictionary_locations[key] === rejectionLocation_stringValue);

    // Find which indices in their respective arrays correspond to the rejection location and the board part number ...
    // ... and from these, determine which index of the 'actionCounts' array this action's [location, part number] combination corresponds to, and increment it by 1
    rejectionCounts_array[(rejectionLocations.indexOf(rejectionLocation) * boardPartNumbers.length) + boardPartNumbers.indexOf(board.partNumber)] += 1;
  }

  // We need the return of this function to be an array of OBJECTS, to match the return of the 'Components.counts_byPartNumberAndLocation()' function ...
  // ... since both function return to the same M2M script, which needs to output both sets of data in a consistent manner
  // Set up a new empty array, and for each [location, part number] combination, create and fill a new object with the appropriate fields and values to match those from the other function
  let actionCounts = [];

  for (const [locationIndex, location] of rejectionLocations.entries()) {
    for (const [partNumberIndex, partNumber] of boardPartNumbers.entries()) {
      actionCounts.push({
        'count': rejectionCounts_array[(locationIndex * boardPartNumbers.length) + partNumberIndex],
        'partNumber': partNumber,
        'location': location,
      })
    }
  }

  // Return the array of objects
  return actionCounts;
}


/// Auto-complete an action ID string as it is being typed
/// This function actually returns a list of action records with matching action IDs to that being typed
async function autoCompleteId(inputString, limit = 10) {
  // Remove any underscores and dashes from the input string
  let q = inputString.replace(/[_-]/g, '');

  // Calculate the minimum and maximum possible hexadecimal values of the input string
  // The action ID is 24 alphanumeric characters long, so the minimum value is given by the input string padded out to this length with '0' characters, and the maximum by padding using 'F' characters
  const bitlow = new ObjectId(q.padEnd(24, '0'));
  const bithigh = new ObjectId(q.padEnd(24, 'F'));

  let aggregation_stages = [];

  // Set up the DB query match condition to be that a record's action ID must have a hexidecimal value between the minimum and maximum values calculated above
  let match_condition = {
    actionId: {
      $gte: bitlow,
      $lte: bithigh,
    },
  };

  aggregation_stages.push({ $match: match_condition });

  // Select only the latest version of each record
  // First sort the matching records by record version ... highest first
  // Then group the records by the action ID (i.e. each group contains all versions of the same action), and select only the first (highest version number) entry in each group
  // Finally, set which fields in the first record are to be returned for use in subsequent aggregation stages
  aggregation_stages.push({ $sort: { 'recordVersion': -1 } });
  aggregation_stages.push({
    $group: {
      _id: { actionId: '$actionId' },
      recordDate: { '$first': '$recordDate' },
      actionId: { '$first': '$actionId' },
      typeFormName: { '$first': '$typeFormName' },
    },
  });

  // Re-sort the records by record date ... most recent first
  aggregation_stages.push({ $sort: { recordDate: -1 } });

  // Limit the number of returned matching records, just so the interface doesn't get too busy
  aggregation_stages.push({ $limit: limit });

  // Query the 'actions' records collection using the aggregation stages defined above
  let records = await db.collection('actions')
    .aggregate(aggregation_stages)
    .toArray();

  // Return the entire list of matching records
  return records;
}


module.exports = {
  save,
  addImageStrings,
  removeImageString,
  retrieve,
  versions,
  list,
  boardRejectionCounts_byPartNumberAndLocation,
  autoCompleteId,
}
