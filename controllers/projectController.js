const oracledb = require("oracledb");
const {buildVisibilityOracle} = require('../utils/visibilityOracle')
const XLSX = require("xlsx");

// Helper for UI date formatting
const formatDate = (date) => {
  if (!date) return null;
  const d = new Date(date);
  const day = String(d.getDate()).padStart(2, "0");
    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
                      "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const month = monthNames[d.getMonth()];
  const year = d.getFullYear();
  return `${day}-${month}-${year}`; // or any format you want
};

const formatProjectDates = (project) => {
  return {
    ...project,
    startDateDisplay: formatDate(project.startDate),
    plannedEndDateDisplay: formatDate(project.plannedEndDate),
    sprintStartDateDisplay: formatDate(project.sprintStartDate),
    sprintEndDateDisplay: formatDate(project.sprintEndDate),
    createdAtDisplay: formatDate(project.createdAt),
    updatedAtDisplay: formatDate(project.updatedAt),
    uatReleaseDateDisplay: formatDate(project.uatReleaseDate),
    goLiveEndDateDisplay: formatDate(project.goLiveEndDate)
  };
};

// Utility to calculate man-days (excluding weekends)
async function calculateManDays(start, end) {
  if (!start || !end) return null;
  const startDate = new Date(start);
  const endDate = new Date(end);
  
  let count = 0;
  const currentDate = new Date(startDate);
  
  while (currentDate <= endDate) {
    const dayOfWeek = currentDate.getDay();
    if (dayOfWeek !== 0 && dayOfWeek !== 6) { // Exclude Sunday (0) and Saturday (6)
      count++;
    }
    currentDate.setDate(currentDate.getDate() + 1);
  }
  
  return count > 0 ? count : 0;
}

// Auto-update project tracking status
async function updateTrackingStatus(project) {
  const today = new Date();
  const updates = {};

  // Define stages in order
  const stages = [
    "BRS_Discussion",
    "Approach_Preparation",
    "Approach_Finalization",
    "Under_Development",
    "Under_QA",
    "Under_UAT",
    "UAT_Signoff",
    "Under_Preprod",
    "Preprod_Signoff",
    "Live"
  ];

  const stageIndex = stages.indexOf(project.projectStage);

  // ------------------- On Track Status -------------------
  if (project.startDate && project.plannedEndDate) {
    const daysRemaining = calculateManDays(today, new Date(project.plannedEndDate));
    updates.onTrackStatus = daysRemaining <= 0 ? "Delayed" : "On Track";
  }

  // ------------------- Sprint Dates -------------------
  const devIndex = stages.indexOf("Under_Development");
  if (stageIndex === devIndex && !project.sprintStartDate) {
    updates.sprintStartDate = today;
    updates.sprintEndDate = null; // will complete when leaving development
  } else if (stageIndex > devIndex && project.sprintStartDate && !project.sprintEndDate) {
    // Leaving development → set sprint end
    updates.sprintEndDate = today;
  } else if (stageIndex < devIndex) {
    // Rolling back before development → clear sprint dates
    updates.sprintStartDate = null;
    updates.sprintEndDate = null;
  }

  // ------------------- UAT Release Date -------------------
  const uatIndex = stages.indexOf("UAT_Signoff");
  if (stageIndex === uatIndex && !project.uatReleaseDate) {
    updates.uatReleaseDate = today; // first time entering UAT_Signoff
  } else if (stageIndex < uatIndex) {
    updates.uatReleaseDate = null; // rollback
  }
  // stageIndex > uatIndex → keep existing UAT date (forward-safe)

  // ------------------- Go Live Date -------------------
  const liveIndex = stages.indexOf("Live");
  if (stageIndex === liveIndex && !project.goLiveEndDate) {
    updates.goLiveEndDate = today; // first time entering Live
  } else if (stageIndex < liveIndex) {
    updates.goLiveEndDate = null; // rollback
  }
  // stageIndex > liveIndex → keep existing Go Live date

  // ------------------- Man Days -------------------
  if (project.startDate && project.plannedEndDate) {
    updates.manDays = calculateManDays(project.startDate, project.plannedEndDate);
  }

  return updates;
}

exports.createProject = async (req, res) => {
  let connection;
  try {
    connection = await oracledb.getConnection();
    
    const {
      moduleId,applicationName, name, description, startDate,
      plannedEndDate, priority, projectStage = "BRS_Discussion",
      days, dependencyOn, bsgRemarks, techFprTl,
      businessFprTl, bsgFpr, platform, crNumbers,
      roi, brsFilename, projectCost, remarks, team
    } = req.body;

    const managerId = req.user.managerId || req.user.id;

    // ------------------ Date Helpers ------------------
    const parseDate = (d) => {
      if (!d) return null;
      const dateObj = new Date(d);
      if (isNaN(dateObj.getTime())) return null;
      
      // Create a clean Date object at midnight UTC to avoid timezone issues
      return new Date(Date.UTC(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate()));
    };

    const validStart = parseDate(startDate);
    const validEnd = parseDate(plannedEndDate);

    // Use current date if no start date provided
    const finalStartDate = validStart || new Date(Date.UTC(
      new Date().getFullYear(), 
      new Date().getMonth(), 
      new Date().getDate()
    ));

    // ------------------ Man-days ------------------
    let manDaysValue = days ?? (finalStartDate && validEnd ? await calculateManDays(finalStartDate, validEnd) : null);

    // ------------------ On Track Status ------------------
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    let onTrackStatus = "On Track";
    if (validEnd && validEnd < today) {
      onTrackStatus = "Delayed";
    }

    // ------------------ Sprint Dates ------------------
    let sprintStartDate = null;
    let sprintEndDate = null;
    if (projectStage === "Under_Development") {
      sprintStartDate = new Date(Date.UTC(
        today.getFullYear(), 
        today.getMonth(), 
        today.getDate()
      ));
      sprintEndDate = null;
      manDaysValue = manDaysValue || (validEnd ? await calculateManDays(sprintStartDate, validEnd) : null);
    }
    let finalApplicationName = applicationName;
            if (Number(applicationName) && applicationName !== "all") {
              const appRes = await connection.execute(
                `SELECT name FROM applications WHERE id = :id`,
                { id: Number(applicationName) },
                { outFormat: oracledb.OUT_FORMAT_OBJECT }
              );
            
              if (appRes.rows.length > 0) {
                finalApplicationName = appRes.rows[0].NAME;
              }
            }
    // ------------------ Bind Variables ------------------
    const binds = {
      moduleId: moduleId || null,
      applicationName: finalApplicationName || null,
      name: name || null,
      description: description || null,
      startDate: finalStartDate,
      plannedEndDate: validEnd,
      managerId: managerId,
      priority: priority || null,
      projectStage: projectStage,
      dependencyOn: dependencyOn || null,
      bsgRemarks: bsgRemarks || null,
      techFprTl: techFprTl || null,
      businessFprTl: businessFprTl || null,
      bsgFpr: bsgFpr || null,
      platform: platform || null,
      crNumbers: Array.isArray(crNumbers) ? crNumbers.join(",") : (crNumbers || null),
      roi: roi || null,
      brsFilename: brsFilename || null,
      projectCost: projectCost || null,
      sprintStartDate: sprintStartDate,
      sprintEndDate: sprintEndDate,
      manDays: manDaysValue,
      onTrackStatus: onTrackStatus,
      remarks: remarks || null,
      team: team || null,
      newId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
    };

    // ------------------ Insert Project ------------------
    const insertQuery = `
      INSERT INTO projects (
        id, module_id, application_name, name, description, start_date, planned_end_date, manager_id,
        priority, project_stage, dependency_on, bsg_remarks, tech_fpr_tl,
        business_fpr_tl, bsg_fpr, platform, cr_numbers, roi, brs_filename,
        project_cost, sprint_start_date, sprint_end_date, man_days,
        on_track_status, remarks, team
      ) VALUES (
        projects_seq.NEXTVAL, :moduleId, :applicationName, :name, :description, :startDate, :plannedEndDate, :managerId,
        :priority, :projectStage, :dependencyOn, :bsgRemarks, :techFprTl,
        :businessFprTl, :bsgFpr, :platform, :crNumbers, :roi, :brsFilename,
        :projectCost, :sprintStartDate, :sprintEndDate, :manDays,
        :onTrackStatus, :remarks, :team
      ) RETURNING id INTO :newId
    `;

    const result = await connection.execute(insertQuery, binds, { autoCommit: true });
    const projectId = result.outBinds.newId[0];

    res.status(201).json({
      message: "Project created successfully",
      project: {
        id: projectId,
        moduleId,applicationName, name, description,
        startDate: finalStartDate,
        plannedEndDate: validEnd,
        sprintStartDate, sprintEndDate,
        manDays: manDaysValue,
        onTrackStatus, priority, projectStage, dependencyOn, bsgRemarks, techFprTl,
        businessFprTl, bsgFpr, platform, crNumbers, roi, brsFilename, projectCost,
        remarks, team
      }
    });

  } catch (err) {
    console.error("Failed to create project:", err);
    res.status(400).json({ error: err.message });
  } finally {
    if (connection) {
      try { await connection.close(); } catch (err) { console.error(err); }
    }
  }
};

// GET all projects with analytics
const toCamelCase = (obj) => {
  if (!obj) return obj;
  return Object.keys(obj).reduce((acc, key) => {
    const camelKey = key.toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    acc[camelKey] = obj[key];
    return acc;
  }, {});
};

exports.getProjects = async (req, res) => {
  let connection;

  try {
    connection = await oracledb.getConnection();

    const user = req.user;
    const { sqlCondition, binds } = buildVisibilityOracle(user, req.query);
    const filters = {
      moduleId: req.query.moduleId,
      priority: req.query.priority,
      projectStage: req.query.projectStage,
      onTrackStatus: req.query.onTrackStatus,
      startDateFrom: req.query.startDateFrom,
      startDateTo: req.query.startDateTo,
      applicationId: req.query.applicationId
    };

/* ---------------------------------------------------------
   1️⃣ Build visibility WHERE clause
--------------------------------------------------------- */

let where = "";
let finalBinds = { ...binds }; // start with visibility binds

if (req.user.role === "admin" || req.user.role === "employee") {
  // TL → show projects of his manager's modules
  where = `
    WHERE m.manager_id = (
      SELECT manager_id
      FROM employees
      WHERE id = :currentUserId
    )
  `;
  finalBinds = {
    currentUserId: req.user.id
  };
} else {
  // Normal hierarchy visibility
  where = `
    WHERE m.manager_id IN (
      SELECT e.id
      FROM employees e
      WHERE 1=1
      ${sqlCondition}
    )
  `;
}

if (req.user.role === "read_only") {
  where = "WHERE 1=1";
  finalBinds = {};
  where += `
    AND m.application_id IN (
      SELECT application_id
      FROM employee_applications
      WHERE employee_id = :readOnlyUserId
    )
  `;
  finalBinds.readOnlyUserId = Number(req.user.id);
}

   if (filters.moduleId) {
  where += ` AND p.module_id = :moduleId`;
  finalBinds.moduleId = Number(filters.moduleId);
}

if (filters.applicationId && filters.applicationId !== "all") {
  where += ` AND m.application_id = :applicationId`;
  finalBinds.applicationId = Number(filters.applicationId);
}

if (filters.priority) {
  where += ` AND p.priority = :priority`;
  finalBinds.priority = filters.priority;
}

if (filters.projectStage) {
  where += ` AND p.project_stage = :projectStage`;
  finalBinds.projectStage = filters.projectStage;
}

if (filters.onTrackStatus) {
  where += ` AND p.on_track_status = :onTrackStatus`;
  finalBinds.onTrackStatus = filters.onTrackStatus;
}

if (filters.startDateFrom) {
  where += ` AND p.start_date >= TO_DATE(:startDateFrom, 'YYYY-MM-DD')`;
  finalBinds.startDateFrom = filters.startDateFrom;
}

if (filters.startDateTo) {
  where += ` AND p.start_date <= TO_DATE(:startDateTo, 'YYYY-MM-DD')`;
  finalBinds.startDateTo = filters.startDateTo;
}

    /* ---------------------------------------------------------
       2️⃣ Fetch Projects
    --------------------------------------------------------- */

    const query = `
  SELECT
    p.*,
    m.name AS module_name,
    e.name AS tech_tl_name,
    m.application_id
  FROM projects p
  JOIN modules m ON m.id = p.module_id
  LEFT JOIN employees e ON p.tech_fpr_tl = e.id
  ${where}
  ORDER BY p.created_at DESC
`;

const result = await connection.execute(
  query,
  finalBinds,
  { outFormat: oracledb.OUT_FORMAT_OBJECT }
);



    let projects = result.rows.map(toCamelCase);

    /* ---------------------------------------------------------
       3️⃣ Real-Time Status Calculation
    --------------------------------------------------------- */

    const today = new Date();
    today.setHours(0, 0, 0, 0);

const computeOnTrackStatus = (
  plannedEnd,
  projectStage,
  storedStatus,
  goLiveDate
) => {

  if (!plannedEnd) return "On Track";

  const planned = new Date(plannedEnd);

  if (isNaN(planned.getTime()))
    return "On Track";

  planned.setHours(0, 0, 0, 0);

  // --------------------------------------------------
  // ✅ LIVE projects → compare actual live date
  // --------------------------------------------------
  if (projectStage === "Live") {

    if (!goLiveDate)
      return storedStatus || "On Track";

    const live = new Date(goLiveDate);

    if (isNaN(live.getTime()))
      return storedStatus || "On Track";

    live.setHours(0, 0, 0, 0);

    return live > planned
      ? "Delayed"
      : "On Track";
  }

  // --------------------------------------------------
  // Active projects → compare current date
  // --------------------------------------------------
  if(projectStage != "Hold")
  {
  return today > planned
    ? "Delayed"
    : "On Track";
  }

  if(projectStage === "Hold")
  {
    return "On Hold"
  }
};

    const updatedProjects = [];

    for (let project of projects) {
      const storedStatus = project.onTrackStatus;
const computedStatus = computeOnTrackStatus(
  project.plannedEndDate,
  project.projectStage,
  project.onTrackStatus,
  project.goLiveEndDate
);

      // Always return real-time value
      project.onTrackStatus = computedStatus;
      // Sync DB only if mismatch
      if (storedStatus !== computedStatus) {
        await connection.execute(
          `
          UPDATE projects
          SET on_track_status = :status
          WHERE id = :projectId
          `,
          {
            status: computedStatus,
            projectId: project.id
          },
          { autoCommit: true }
        );
      }

      updatedProjects.push(await formatProjectDates(project));
    }

    /* ---------------------------------------------------------
       4️⃣ Analytics
    --------------------------------------------------------- */

    const analytics = {
      total: updatedProjects.length,
      live: updatedProjects.filter(p => p.projectStage === "Live").length,
      byStatus: {
        onTrack: updatedProjects.filter(p => p.onTrackStatus === "On Track").length,
        delayed: updatedProjects.filter(p => p.onTrackStatus === "Delayed").length
      },
      byPriority: {
        high: updatedProjects.filter(p => p.priority === "High").length,
        medium: updatedProjects.filter(p => p.priority === "Medium").length,
        low: updatedProjects.filter(p => p.priority === "Low").length,
        regulatory: updatedProjects.filter(p => p.priority === "Regulatory").length
      },
      byStage: updatedProjects.reduce((acc, project) => {
        acc[project.projectStage] = (acc[project.projectStage] || 0) + 1;
        return acc;
      }, {})
    };

    res.json({
      projects: updatedProjects,
      analytics,
      filters: req.query
    });

  } catch (err) {
    console.error("Failed to fetch projects:", err);
    res.status(500).json({ error: err.message });
  } finally {
    if (connection) await connection.close();
  }
};


// ---------------------------
// GET project names only
exports.getProjectNames = async (req, res) => {
  let connection;

  try {
    connection = await oracledb.getConnection();

    const user = req.user;
    const { sqlCondition, binds } = buildVisibilityOracle(user, req.query);

    const { applicationId, moduleId } = req.query;

    /* ---------------------------------------------------------
       1️⃣ Build visibility WHERE clause
    --------------------------------------------------------- */

    let where = "";
    let finalBinds = {};

    if (user.role === "admin" || user.role === "employee") {
      // TL → show projects of his manager's modules
      where = `
        WHERE m.manager_id = (
          SELECT manager_id
          FROM employees
          WHERE id = :currentUserId
        )
      `;

      finalBinds.currentUserId = user.id;

    } else {
      // Normal hierarchy visibility
      where = `
        WHERE m.manager_id IN (
          SELECT e.id
          FROM employees e
          WHERE 1=1
          ${sqlCondition}
        )
      `;

      finalBinds = { ...binds };
    }

    /* ---------------------------------------------------------
       2️⃣ Optional Filters
    --------------------------------------------------------- */

    if (user.role === "read_only") {
      where = "WHERE 1=1";
      finalBinds = {};
      where += `
        AND m.application_id IN (
          SELECT application_id
          FROM employee_applications
          WHERE employee_id = :readOnlyUserId
        )
      `;
      finalBinds.readOnlyUserId = Number(user.id);
    }

    if (applicationId && applicationId !== "all") {
      where += ` AND m.application_id = :applicationId`;
      finalBinds.applicationId = Number(applicationId);
    }

    if (moduleId) {
      where += ` AND p.module_id = :moduleId`;
      finalBinds.moduleId = Number(moduleId);
    }

    /* ---------------------------------------------------------
       3️⃣ Execute Query
    --------------------------------------------------------- */

    const query = `
      SELECT
        p.id,
        p.module_id,
        p.name
      FROM projects p
      JOIN modules m ON m.id = p.module_id
      ${where}
      ORDER BY p.created_at DESC
    `;

    const result = await connection.execute(
      query,
      finalBinds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const projects = result.rows.map(row => ({
      id: row.ID,
      moduleId: row.MODULE_ID,
      name: row.NAME
    }));

    res.json(projects);

  } catch (err) {
    console.error("Failed to fetch project names:", err);
    res.status(500).json({ error: err.message });
  } finally {
    if (connection) {
      try { await connection.close(); }
      catch (err) { console.error(err); }
    }
  }
};


// ---------------------------
// GET single project with recommendations
exports.getProjectById = async (req, res) => {
  let connection;
  try {
    connection = await oracledb.getConnection();
    const projectId = req.params.id;
    const managerId = req.user.managerId || req.user.id;
    const isReadOnly = req.user.role === "read_only";

    const result = await connection.execute(
      `SELECT p.*, m.name AS module_name
       FROM projects p
       LEFT JOIN modules m ON p.module_id = m.id
       WHERE p.id = :projectId
         AND (
           (:isReadOnly = 1 AND m.application_id IN (
             SELECT application_id
             FROM employee_applications
             WHERE employee_id = :readOnlyUserId
           ))
           OR (:isReadOnly = 0 AND p.manager_id = :managerId)
         )`,
      {
        projectId,
        managerId,
        isReadOnly: isReadOnly ? 1 : 0,
        readOnlyUserId: Number(req.user.id),
      },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const project = result.rows[0];
    if (!project) return res.status(404).json({ error: "Project not found or access denied" });

    // Auto-update tracking status
    const updates = updateTrackingStatus(project);
    if (Object.keys(updates).length > 0) {
      const updateQuery = `
        UPDATE projects
        SET ${Object.keys(updates).map(k => `${k} = :${k}`).join(", ")}
        WHERE id = :projectId
      `;
      await connection.execute(updateQuery, { ...updates, projectId: project.ID }, { autoCommit: true });
      Object.assign(project, updates);
    }

    // Generate recommendations
    const recommendations = [];
    if (project.onTrackStatus === "Delayed") {
      recommendations.push({ type: "warning", message: "Project is delayed. Consider reviewing timeline and resources." });
    }
    if (!project.dependencyOn && project.priority === "High") {
      recommendations.push({ type: "info", message: "High priority project with no dependencies listed. Verify if there are implicit dependencies." });
    }
    if (project.manDays && project.manDays > 100) {
      recommendations.push({ type: "suggestion", message: "Large project detected. Consider breaking into smaller modules or phases." });
    }

    res.json({
      project: formatProjectDates(project),
      recommendations,
      autoUpdated: Object.keys(updates).length > 0 ? updates : null
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  } finally {
    if (connection) await connection.close();
  }
};

// Update Project with enhanced automation (OracleDB)
exports.updateProject = async (req, res) => {
  let connection;
  try {
    connection = await oracledb.getConnection();

    const managerId = req.user.managerId || req.user.id;
    const projectId = req.params.id;

    // --------------------------------------------------
    // Fetch updater name
    // --------------------------------------------------
    const userResult = await connection.execute(
      `SELECT name FROM employees WHERE id = :id`,
      { id: req.user.id },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );
    const updatedBy = userResult.rows[0]?.NAME || `User-${req.user.id}`;

    // --------------------------------------------------
    // Fetch existing project
    // --------------------------------------------------
    const projectResult = await connection.execute(
      `SELECT * FROM projects WHERE id = :id AND manager_id = :managerId`,
      { id: projectId, managerId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    if (!projectResult.rows?.length) {
      return res.status(404).json({ error: "Project not found or access denied" });
    }

    const currentProject = projectResult.rows[0];

    // --------------------------------------------------
    // Utilities
    // --------------------------------------------------
    const parseDate = (d) => {
      if (!d) return null;
      const date = new Date(d);
      if (isNaN(date.getTime())) return null;
      date.setHours(0, 0, 0, 0);
      return date;
    };

    const today = new Date();
    today.setHours(0, 0, 0, 0);

// const computeOnTrackStatus = (plannedEnd, projectStage, currentOnTrackStatus) => {
//   // Only preserve Delayed permanently if project is already Live
//   if (projectStage === "Live" && currentOnTrackStatus === "Delayed") return "Delayed";

//   // Active project — always recompute fresh from the date
//   if (!plannedEnd) return "On Track";
//   const planned = new Date(plannedEnd);
//   planned.setHours(0, 0, 0, 0);
//   return today > planned ? "Delayed" : "On Track";
// };

const computeOnTrackStatus = (
  plannedEnd,
  projectStage,
  currentOnTrackStatus,
  goLiveDate
) => {

  // --------------------------------------------------
// HOLD projects are frozen
// --------------------------------------------------
if (projectStage === "Hold") {
  return "On Hold";
}

  if (!plannedEnd) return "On Track";

  const planned = new Date(plannedEnd);
  planned.setHours(0, 0, 0, 0);

  // --------------------------------------------------
  // ✅ If project is LIVE, compare actual live date
  // --------------------------------------------------
  if (projectStage === "Live") {

    if (!goLiveDate) return "On Track";

    const live = new Date(goLiveDate);
    live.setHours(0, 0, 0, 0);

    return live > planned ? "Delayed" : "On Track";
  }

  // --------------------------------------------------
  // Active project → compare today
  // --------------------------------------------------
  return today > planned ? "Delayed" : "On Track";
};

    const parseClobJson = async (clob) => {
  if (!clob) return [];
  try {
    if (clob instanceof oracledb.Lob) {
      let data = "";
      clob.setEncoding("utf8");
      for await (const chunk of clob) data += chunk;
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed)) return parsed;
      if (typeof parsed === "object" && parsed !== null) return Object.values(parsed); // 👈 recover object data
      return [];
    }
    const parsed = JSON.parse(clob);
    if (Array.isArray(parsed)) return parsed;
    if (typeof parsed === "object" && parsed !== null) return Object.values(parsed); // 👈 recover object data
    return [];
  } catch {
    return [];
  }
};

    // --------------------------------------------------
    // Allowed fields
    // --------------------------------------------------
    const allowedFields = {
      module_id: req.body.moduleId ?? currentProject.MODULE_ID,
      name: req.body.name ?? currentProject.NAME,
      description: req.body.description ?? currentProject.DESCRIPTION,
      start_date: req.body.startDate
        ? parseDate(req.body.startDate)
        : currentProject.START_DATE,
      planned_end_date: req.body.plannedEndDate
        ? parseDate(req.body.plannedEndDate)
        : currentProject.PLANNED_END_DATE,
      priority: req.body.priority ?? currentProject.PRIORITY,
      project_stage: req.body.projectStage ?? currentProject.PROJECT_STAGE,
      days: req.body.days ?? currentProject.DAYS,
      dependency_on: req.body.dependencyOn ?? currentProject.DEPENDENCY_ON,
      bsg_remarks: req.body.bsgRemarks ?? currentProject.BSG_REMARKS,
      tech_fpr_tl: req.body.techFprTl ?? currentProject.TECH_FPR_TL,
      business_fpr_tl:
        req.body.businessFprTl ?? currentProject.BUSINESS_FPR_TL,
      bsg_fpr: req.body.bsgFpr ?? currentProject.BSG_FPR,
      platform: req.body.platform ?? currentProject.PLATFORM,
      cr_numbers: req.body.crNumbers ?? currentProject.CR_NUMBERS,
      roi: req.body.roi ?? currentProject.ROI,
      brs_filename: req.body.brsFilename ?? currentProject.BRS_FILENAME,
      project_cost: req.body.projectCost ?? currentProject.PROJECT_COST,
      remarks: req.body.remarks ?? currentProject.REMARKS,
      discussion_delay_reason:
        req.body.discussionDelayReason ??
        currentProject.DISCUSSION_DELAY_REASON,
      team: req.body.team ?? currentProject.TEAM,
      application_name:
  req.body.applicationName ?? currentProject.APPLICATION_NAME,
    };

    // --------------------------------------------------
    // STAGE TRANSITION LOGIC (FIX)
    // --------------------------------------------------
    const stages = [
      "BRS_Discussion",
      "Approach_Preparation",
      "Approach_Finalization",
      "Under_Development",
      "Under_QA",
      "Under_UAT",
      "UAT_Signoff",
      "Under_Preprod",
      "Preprod_Signoff",
      "Live",
      "Hold",
    ];

    const oldStageIndex = stages.indexOf(currentProject.PROJECT_STAGE);
    const newStageIndex = stages.indexOf(allowedFields.project_stage);
const isHoldProject =
  allowedFields.project_stage === "Hold";

if (isHoldProject) {

  // Freeze existing values
  allowedFields.sprint_start_date =
    currentProject.SPRINT_START_DATE;

  allowedFields.sprint_end_date =
    currentProject.SPRINT_END_DATE;

  allowedFields.uat_release_date =
    currentProject.UAT_RELEASE_DATE;

  allowedFields.go_live_end_date =
    currentProject.GO_LIVE_END_DATE;

} else {

  // Existing sprint/UAT/live logic

  if (newStageIndex >= stages.indexOf("Under_Development")) {
    allowedFields.sprint_start_date =
      currentProject.SPRINT_START_DATE ||
      (allowedFields.project_stage === "Under_Development"
        ? today
        : null);

    allowedFields.sprint_end_date =
      currentProject.PROJECT_STAGE === "Under_Development" &&
      newStageIndex > oldStageIndex
        ? today
        : currentProject.SPRINT_END_DATE || null;
  } else {
    allowedFields.sprint_start_date = null;
    allowedFields.sprint_end_date = null;
  }

  const uatIndex = stages.indexOf("UAT_Signoff");
  allowedFields.uat_release_date =
    oldStageIndex < uatIndex && newStageIndex >= uatIndex
      ? currentProject.UAT_RELEASE_DATE || today
      : newStageIndex < uatIndex
      ? null
      : currentProject.UAT_RELEASE_DATE;

  const liveIndex = stages.indexOf("Live");
  allowedFields.go_live_end_date =
    oldStageIndex < liveIndex && newStageIndex >= liveIndex
      ? currentProject.GO_LIVE_END_DATE || today
      : newStageIndex < liveIndex
      ? null
      : currentProject.GO_LIVE_END_DATE;
}
    // Man-days
if (allowedFields.project_stage === "Hold") {

  // Freeze current value
  allowedFields.man_days = currentProject.MAN_DAYS;

} else {

  allowedFields.man_days =
    allowedFields.start_date &&
    allowedFields.planned_end_date
      ? await calculateManDays(
          allowedFields.start_date,
          allowedFields.planned_end_date
        )
      : currentProject.MAN_DAYS;

}

    // --------------------------------------------------
    // Auto compute on_track_status
    // --------------------------------------------------
    // ✅ Correct call
if (
  String(allowedFields.project_stage).trim().toLowerCase() === "hold"
) {
  allowedFields.on_track_status = "On Hold";
} else {
  allowedFields.on_track_status = computeOnTrackStatus(
    allowedFields.planned_end_date,
    allowedFields.project_stage,
    currentProject.ON_TRACK_STATUS,
    allowedFields.go_live_end_date
  );
}

    // --------------------------------------------------
    // PROJECT_CHANGES_RECEIVED (MERGE)
    // --------------------------------------------------
    const existingChanges = await parseClobJson(
      currentProject.PROJECT_CHANGES_RECEIVED
    );
let projectChanges = req.body.projectChangesReceived;

if (typeof projectChanges === "string") {
  try {
    projectChanges = JSON.parse(projectChanges);
  } catch {
    projectChanges = [];
  }
}

const incomingChanges = Array.isArray(projectChanges)
  ? projectChanges.map((c) => ({
      date: c.date,
      stage: c.stage,
      details: c.details,
      updatedBy,
      timestamp: c.timestamp || new Date().toISOString(),
    }))
  : [];

    const mergedChanges = [...existingChanges, ...incomingChanges];
    const finalProjectChangesReceived =
      mergedChanges.length > 0 ? JSON.stringify(mergedChanges) : null;

    // --------------------------------------------------
    // CHANGE LOG (SYSTEM AUDIT)
    // --------------------------------------------------
    const changes = {};
    for (const [key, newValue] of Object.entries(allowedFields)) {
      const oldValue = currentProject[key.toUpperCase()];
      const oldNorm = oldValue ?? null;
      const newNorm = newValue ?? null;

      const isDate =
        oldNorm instanceof Date ||
        newNorm instanceof Date ||
        (!isNaN(Date.parse(oldNorm)) && !isNaN(Date.parse(newNorm)));

      const different = isDate
        ? new Date(oldNorm || 0).getTime() !==
          new Date(newNorm || 0).getTime()
        : oldNorm !== newNorm;

      if (different) {
        changes[key] = { old: oldNorm, new: newNorm };
      }
    }

    const changeLog = await parseClobJson(currentProject.CHANGE_LOG);
    if (Object.keys(changes).length) {
      changeLog.push({
        timestamp: new Date(),
        updatedBy,
        changes,
      });
    }
    // --------------------------------------------------
    // UPDATE PROJECT
    // --------------------------------------------------
    await connection.execute(
      `
      UPDATE projects SET
        module_id = :module_id,
        application_name = :application_name,
        name = :name,
        description = :description,
        start_date = :start_date,
        planned_end_date = :planned_end_date,
        priority = :priority,
        project_stage = :project_stage,
        days = :days,
        dependency_on = :dependency_on,
        bsg_remarks = :bsg_remarks,
        tech_fpr_tl = :tech_fpr_tl,
        business_fpr_tl = :business_fpr_tl,
        bsg_fpr = :bsg_fpr,
        platform = :platform,
        cr_numbers = :cr_numbers,
        roi = :roi,
        brs_filename = :brs_filename,
        project_cost = :project_cost,
        remarks = :remarks,
        discussion_delay_reason = :discussion_delay_reason,
        team = :team,
        sprint_start_date = :sprint_start_date,
        sprint_end_date = :sprint_end_date,
        uat_release_date = :uat_release_date,
        go_live_end_date = :go_live_end_date,
        man_days = :man_days,
        on_track_status = :on_track_status,
        project_changes_received = :project_changes_received,
        updated_at = SYSTIMESTAMP,
        updated_by = :updated_by,
        change_log = :change_log
      WHERE id = :id AND manager_id = :managerId
      `,
      {
        ...allowedFields,
        project_changes_received: finalProjectChangesReceived,
        change_log: changeLog.length ? JSON.stringify(changeLog) : null,
        updated_by: updatedBy,
        id: projectId,
        managerId,
      },
      { autoCommit: true }
    );
    // --------------------------------------------------
    // Fetch updated project
    // --------------------------------------------------
    const updated = await connection.execute(
      `SELECT * FROM projects WHERE id = :id`,
      { id: projectId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    res.json({
      message: "Project updated successfully",
      project: updated.rows[0],
      updatedBy,
      changes,
    });
    
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message });
  } finally {
    if (connection) await connection.close();
  }
};

// Delete Project
exports.deleteProject = async (req, res) => {
  let connection;
  try {
    connection = await oracledb.getConnection();
    const managerId = req.user.managerId || req.user.id;
    const projectId = req.params.id;

    // Fetch the project first
    const result = await connection.execute(
      `SELECT * FROM projects WHERE id = :id AND manager_id = :managerId`,
      { id: projectId, managerId },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    if (!result.rows || result.rows.length === 0) {
      return res.status(404).json({ error: "Project not found or access denied" });
    }

    const project = result.rows[0];

    // Delete project
    await connection.execute(
      `DELETE FROM projects WHERE id = :id AND manager_id = :managerId`,
      { id: projectId, managerId },
      { autoCommit: true }
    );

    // // Remove project reference from module
    // await connection.execute(
    //   `UPDATE modules
    //    SET projects = projects - :proj_id
    //    WHERE id = :moduleId AND manager_id = :managerId`,
    //   { proj_id: projectId, moduleId: project.MODULE_ID, managerId },
    //   { autoCommit: true }
    // );

    res.json({
      message: "Project deleted successfully",
      deletedProject: {
        id: project.ID,
        name: project.NAME,
        module: project.MODULE_ID
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  } finally {
    if (connection) {
      try { await connection.close(); } catch (err) { console.error(err); }
    }
  }
};

// Get project analytics
exports.getProjectAnalytics = async (req, res) => {
  let connection;

  try {
    connection = await oracledb.getConnection();

    const user = req.user;
    const { sqlCondition, binds } = buildVisibilityOracle(user, req.query);
    const { applicationId } = req.query;

    /* ---------------------------------------------------------
       1️⃣ Build visibility WHERE clause
    --------------------------------------------------------- */

    let where = "";
    let finalBinds = {};

    if (user.role === "admin") {
      // TL → show analytics of his manager's modules
      where = `
        WHERE m.manager_id = (
          SELECT manager_id
          FROM employees
          WHERE id = :currentUserId
        )
      `;
      finalBinds.currentUserId = user.id;
    } else {
      // Normal hierarchy visibility
      where = `
        WHERE m.manager_id IN (
          SELECT e.id
          FROM employees e
          WHERE 1=1
          ${sqlCondition}
        )
      `;
      finalBinds = { ...binds };
    }

    /* ---------------------------------------------------------
       2️⃣ Read-only application restriction and optional filter
    --------------------------------------------------------- */

    if (user.role === "read_only") {
      where = "WHERE 1=1";
      finalBinds = {};
      where += `
        AND m.application_id IN (
          SELECT application_id
          FROM employee_applications
          WHERE employee_id = :readOnlyUserId
        )
      `;
      finalBinds.readOnlyUserId = Number(user.id);
    }

    if (applicationId && applicationId !== "all") {
      where += ` AND m.application_id = :applicationId`;
      finalBinds.applicationId = Number(applicationId);
    }

    /* ---------------------------------------------------------
       3️⃣ Fetch Projects via Modules
    --------------------------------------------------------- */

    const query = `
      SELECT
        p.*,
        m.name AS module_name,
        m.application_id
      FROM projects p
      JOIN modules m ON p.module_id = m.id
      ${where}
    `;

    const result = await connection.execute(
      query,
      finalBinds,
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const projects = result.rows || [];

    /* ---------------------------------------------------------
       4️⃣ Analytics Computation
    --------------------------------------------------------- */

    const analytics = {
      overview: {
        total: projects.length,
        active: projects.filter(p =>
          !["Live", "Hold", "Dropped"].includes(p.PROJECT_STAGE)
        ).length,
        completed: projects.filter(p =>
          p.PROJECT_STAGE === "Live"
        ).length,
        delayed: projects.filter(p =>
          p.ON_TRACK_STATUS === "Delayed"
        ).length,
      },

      byModule: projects.reduce((acc, project) => {
        const moduleName = project.MODULE_NAME || "Unknown";
        acc[moduleName] = (acc[moduleName] || 0) + 1;
        return acc;
      }, {}),

      timeline: {
        thisMonth: projects.filter(p => {
          if (!p.START_DATE) return false;
          const start = new Date(p.START_DATE);
          const now = new Date();
          return (
            start.getMonth() === now.getMonth() &&
            start.getFullYear() === now.getFullYear()
          );
        }).length,

        nextMonth: projects.filter(p => {
          if (!p.PLANNED_END_DATE) return false;
          const end = new Date(p.PLANNED_END_DATE);
          const nextMonth = new Date();
          nextMonth.setMonth(nextMonth.getMonth() + 1);
          return (
            end.getMonth() === nextMonth.getMonth() &&
            end.getFullYear() === nextMonth.getFullYear()
          );
        }).length,
      },

      costs: {
        total: projects.reduce(
          (sum, p) => sum + (p.PROJECT_COST || 0),
          0
        ),

        average:
          projects.length > 0
            ? projects.reduce(
                (sum, p) => sum + (p.PROJECT_COST || 0),
                0
              ) / projects.length
            : 0,

        byPriority: projects.reduce((acc, project) => {
          const priority = project.PRIORITY || "Unknown";
          acc[priority] =
            (acc[priority] || 0) + (project.PROJECT_COST || 0);
          return acc;
        }, {}),
      },
    };

    res.json(analytics);

  } catch (err) {
    console.error("Failed to fetch project analytics:", err);
    res.status(500).json({ error: err.message });
  } finally {
    if (connection) {
      try { await connection.close(); }
      catch (err) { console.error(err); }
    }
  }
};


//download bulk template
exports.downloadProjectBulkTemplate = async (req, res) => {
  try {
    const headers = [
      "Application",
      "Module",
      "Team",
      "Project Name",
      "Description",
      "Start Date",
      "Planned End Date",
      "Estimated Days",
      "Priority",
      "Project Stage",
      "Project Cost",
      "ROI",
      "Platform",
      "CR Numbers",
      "Tech FPR TL",
      "Business FPR TL",
      "BSG FPR",
      "BRS Filename",
      "Dependencies",
      "BSG Remarks",
      "Remarks"
    ];

    const worksheet = XLSX.utils.aoa_to_sheet([
      headers
    ]);

    const instructions = [
      ["Project Bulk Upload - Instructions"],
      [""],
      ["Required Fields"],
      ["Application", "Required"],
      ["Module", "Required"],
      ["Project Name", "Required"],
      [""],
      ["Optional Fields"],
      ["Team", "Optional"],
      ["Description", "Optional"],
      ["Start Date", "YYYY-MM-DD"],
      ["Planned End Date", "YYYY-MM-DD"],
      ["Estimated Days", "Optional - numeric"],
      ["Priority", "Must match existing priority values"],
      ["Project Stage", "Must match existing project stage values"],
      ["Project Cost", "Optional - numeric"],
      ["ROI", "Optional - numeric"],
      ["Platform", "Optional"],
      ["CR Numbers", "Optional"],
      ["Tech FPR TL", "Optional"],
      ["Business FPR TL", "Optional"],
      ["BSG FPR", "Optional"],
      ["BRS Filename", "Optional"],
      ["Dependencies", "Optional"],
      ["BSG Remarks", "Optional"],
      ["Remarks", "Optional"],
      [""],
      ["Application / Module Creation"],
      [
        "If the Application does not exist",
        "it will be created automatically during confirmation."
      ],
      [
        "If the Module does not exist",
        "it will be created automatically under the selected Application."
      ],
      [""],
      ["Important"],
      [
        "Validation happens before any data is inserted into the database."
      ],
      [
        "Data is inserted only after the user confirms the upload."
      ]
    ];

    const instructionSheet = XLSX.utils.aoa_to_sheet(instructions);

    // Column widths
    worksheet["!cols"] = headers.map((header) => ({
      wch: Math.max(header.length + 3, 18)
    }));

    instructionSheet["!cols"] = [
      { wch: 35 },
      { wch: 70 }
    ];

    const workbook = XLSX.utils.book_new();

    XLSX.utils.book_append_sheet(
      workbook,
      worksheet,
      "Projects"
    );

    XLSX.utils.book_append_sheet(
      workbook,
      instructionSheet,
      "Instructions"
    );

    const buffer = XLSX.write(workbook, {
      type: "buffer",
      bookType: "xlsx"
    });

    res.setHeader(
      "Content-Disposition",
      "attachment; filename=Projects_Bulk_Upload_Template.xlsx"
    );

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );

    res.send(buffer);

  } catch (err) {
    console.error(
      "Failed to generate project bulk upload template:",
      err
    );

    res.status(500).json({
      error: "Failed to generate bulk upload template"
    });
  }
};

exports.validateBulkProjects = async (req, res) => {
  let connection;

  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: "Please upload an Excel file"
      });
    }

    connection = await oracledb.getConnection();

    // --------------------------------------------------
    // 1. Read Excel
    // --------------------------------------------------

    const workbook = XLSX.read(req.file.buffer, {
      type: "buffer",
      cellDates: true
    });

    if (!workbook.SheetNames.length) {
      return res.status(400).json({
        success: false,
        error: "Excel file does not contain any sheet"
      });
    }

    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];

    const rows = XLSX.utils.sheet_to_json(worksheet, {
      defval: "",
      raw: false
    });

    if (!rows.length) {
      return res.status(400).json({
        success: false,
        error: "Excel file does not contain any project rows"
      });
    }

    // --------------------------------------------------
    // 2. Allowed values
    // --------------------------------------------------

    const allowedStages = [
      "BRS_Discussion",
      "Approach_Preparation",
      "Approach_Finalization",
      "Under_Development",
      "Under_QA",
      "Under_UAT",
      "UAT_Signoff",
      "Under_Preprod",
      "Preprod_Signoff",
      "Live",
      "Hold"
    ];

    const allowedPriorities = [
      "High",
      "Medium",
      "Low",
      "Regulatory"
    ];

    // --------------------------------------------------
    // 3. Fetch existing Applications
    // --------------------------------------------------

    const applicationResult = await connection.execute(
      `
        SELECT ID, NAME
        FROM applications
      `,
      {},
      {
        outFormat: oracledb.OUT_FORMAT_OBJECT
      }
    );

    const applicationMap = new Map();

    applicationResult.rows.forEach((row) => {
      applicationMap.set(
        String(row.NAME).trim().toLowerCase(),
        {
          id: row.ID,
          name: row.NAME
        }
      );
    });

    // --------------------------------------------------
    // 4. Fetch existing Modules
    // --------------------------------------------------

    const moduleResult = await connection.execute(
      `
        SELECT ID, NAME, DESCRIPTION, MANAGER_ID, APPLICATION_ID
        FROM modules
      `,
      {},
      {
        outFormat: oracledb.OUT_FORMAT_OBJECT
      }
    );

    const moduleMap = new Map();

    moduleResult.rows.forEach((row) => {
      const key = `${row.APPLICATION_ID || ""}|${String(
        row.NAME
      ).trim().toLowerCase()}`;

      moduleMap.set(key, {
        id: row.ID,
        name: row.NAME,
        description: row.DESCRIPTION,
        managerId: row.MANAGER_ID,
        applicationId: row.APPLICATION_ID
      });
    });

    // --------------------------------------------------
    // 5. Fetch employees
    // --------------------------------------------------

    const employeeResult = await connection.execute(
      `
        SELECT ID, NAME
        FROM employees
      `,
      {},
      {
        outFormat: oracledb.OUT_FORMAT_OBJECT
      }
    );

    const employeeMap = new Map();

    employeeResult.rows.forEach((row) => {
      employeeMap.set(
        String(row.NAME).trim().toLowerCase(),
        {
          id: row.ID,
          name: row.NAME
        }
      );

      employeeMap.set(
        String(row.ID),
        {
          id: row.ID,
          name: row.NAME
        }
      );
    });

    // --------------------------------------------------
    // 6. Existing project names
    // --------------------------------------------------

    const projectResult = await connection.execute(
      `
        SELECT ID, NAME
        FROM projects
      `,
      {},
      {
        outFormat: oracledb.OUT_FORMAT_OBJECT
      }
    );

    const existingProjectNames = new Map();

    projectResult.rows.forEach((row) => {
      existingProjectNames.set(
        String(row.NAME).trim().toLowerCase(),
        row.ID
      );
    });

    // --------------------------------------------------
    // 7. Normalize helper
    // --------------------------------------------------

    const clean = (value) => {
      if (value === null || value === undefined) {
        return "";
      }

      return String(value).trim();
    };

    const parseNumber = (value) => {
      if (value === null || value === undefined || value === "") {
        return null;
      }

      const number = Number(value);

      return Number.isFinite(number) ? number : null;
    };

    const parseDate = (value) => {
      if (!value) return null;

      const date = new Date(value);

      if (isNaN(date.getTime())) {
        return null;
      }

      return date;
    };

    // --------------------------------------------------
    // 8. Track duplicates inside Excel
    // --------------------------------------------------

    const excelProjectNames = new Set();

    const newApplications = new Map();
    const newModules = new Map();

    const validatedRows = [];

    // --------------------------------------------------
    // 9. Validate every Excel row
    // --------------------------------------------------

    rows.forEach((row, index) => {
      const rowNumber = index + 2;

      const errors = [];

      const application = clean(row.Application);
      const module = clean(row.Module);
      const projectName = clean(row["Project Name"]);

      const team = clean(row.Team);
      const description = clean(row.Description);

      const startDateRaw = clean(row["Start Date"]);
      const plannedEndDateRaw = clean(row["Planned End Date"]);

      const estimatedDaysRaw = clean(row["Estimated Days"]);
      const priority = clean(row.Priority);

      const projectStage =
        clean(row["Project Stage"]) || "BRS_Discussion";

      const projectCostRaw = clean(row["Project Cost"]);
      const roiRaw = clean(row.ROI);

      const platform = clean(row.Platform);
      const crNumbers = clean(row["CR Numbers"]);

      const techFprTl = clean(row["Tech FPR TL"]);
      const businessFprTl = clean(row["Business FPR TL"]);
      const bsgFpr = clean(row["BSG FPR"]);

      const brsFilename = clean(row["BRS Filename"]);
      const dependencyOn = clean(row.Dependencies);
      const bsgRemarks = clean(row["BSG Remarks"]);
      const remarks = clean(row.Remarks);

      // -----------------------------------------------
      // Required fields
      // -----------------------------------------------

      if (!application) {
        errors.push("Application is required");
      }

      if (!module) {
        errors.push("Module is required");
      }

      if (!projectName) {
        errors.push("Project Name is required");
      }

      // -----------------------------------------------
      // Application
      // -----------------------------------------------

      let applicationInfo = null;
      let applicationStatus = "EXISTING";

      if (application) {
        const applicationKey = application.toLowerCase();

        applicationInfo = applicationMap.get(applicationKey);

        if (!applicationInfo) {
          applicationStatus = "NEW";

          if (!newApplications.has(applicationKey)) {
            newApplications.set(applicationKey, application);
          }
        }
      }

      // -----------------------------------------------
      // Module
      // -----------------------------------------------

      let moduleInfo = null;
      let moduleStatus = "EXISTING";

      if (module && application) {
        const applicationId = applicationInfo?.id || `NEW:${application.toLowerCase()}`;

        const moduleKey = `${applicationId}|${module.toLowerCase()}`;

        moduleInfo = moduleMap.get(moduleKey);

        if (!moduleInfo) {
          moduleStatus = "NEW";

          const newModuleKey = `${application.toLowerCase()}|${module.toLowerCase()}`;

          if (!newModules.has(newModuleKey)) {
            newModules.set(newModuleKey, {
              name: module,
              application: application
            });
          }
        }
      }

      // -----------------------------------------------
      // Project duplicate
      // -----------------------------------------------

      if (projectName) {
        const projectKey = projectName.toLowerCase();

        if (excelProjectNames.has(projectKey)) {
          errors.push(
            "Duplicate Project Name found in Excel"
          );
        } else {
          excelProjectNames.add(projectKey);
        }

        if (existingProjectNames.has(projectKey)) {
          errors.push(
            "Project Name already exists in database"
          );
        }
      }

      // -----------------------------------------------
      // Dates
      // -----------------------------------------------

      const startDate = parseDate(startDateRaw);
      const plannedEndDate = parseDate(plannedEndDateRaw);

      if (startDateRaw && !startDate) {
        errors.push("Invalid Start Date");
      }

      if (plannedEndDateRaw && !plannedEndDate) {
        errors.push("Invalid Planned End Date");
      }

      if (startDate && plannedEndDate) {
        const start = new Date(startDate);
        const end = new Date(plannedEndDate);

        start.setHours(0, 0, 0, 0);
        end.setHours(0, 0, 0, 0);

        if (start > end) {
          errors.push(
            "Start Date cannot be after Planned End Date"
          );
        }
      }

      // -----------------------------------------------
      // Estimated Days
      // -----------------------------------------------

      let estimatedDays = null;

      if (estimatedDaysRaw) {
        estimatedDays = parseNumber(estimatedDaysRaw);

        if (estimatedDays === null) {
          errors.push(
            "Estimated Days must be numeric"
          );
        }
      }

      // -----------------------------------------------
      // Project Cost
      // -----------------------------------------------

      let projectCost = null;

      if (projectCostRaw) {
        projectCost = parseNumber(projectCostRaw);

        if (projectCost === null) {
          errors.push(
            "Project Cost must be numeric"
          );
        }
      }

      // -----------------------------------------------
      // ROI
      // -----------------------------------------------

      let roi = null;

      if (roiRaw) {
        roi = parseNumber(roiRaw);

        if (roi === null) {
          errors.push("ROI must be numeric");
        }
      }

      // -----------------------------------------------
      // Priority
      // -----------------------------------------------

      if (
        priority &&
        !allowedPriorities.includes(priority)
      ) {
        errors.push(
          `Invalid Priority: ${priority}`
        );
      }

      // -----------------------------------------------
      // Project Stage
      // -----------------------------------------------

      if (!allowedStages.includes(projectStage)) {
        errors.push(
          `Invalid Project Stage: ${projectStage}`
        );
      }

      // -----------------------------------------------
      // Tech FPR TL
      // -----------------------------------------------

      let techFprTlInfo = null;

      if (techFprTl) {
        techFprTlInfo = employeeMap.get(
          techFprTl.toLowerCase()
        ) || employeeMap.get(String(techFprTl));

        if (!techFprTlInfo) {
          errors.push(
            `Tech FPR TL not found: ${techFprTl}`
          );
        }
      }

      // -----------------------------------------------
      // Final normalized data
      // -----------------------------------------------

      validatedRows.push({
        rowNumber,

        status: errors.length === 0
          ? "VALID"
          : "INVALID",

        errors,

        application: {
          value: application,
          status: applicationStatus,
          id: applicationInfo?.id || null,
          name: applicationInfo?.name || application
        },

        module: {
          value: module,
          status: moduleStatus,
          id: moduleInfo?.id || null,
          name: module
        },

        data: {
          applicationName: application,
          moduleId: moduleInfo?.id || null,
          moduleName: module,

          team,
          name: projectName,
          description,

          startDate: startDateRaw || null,
          plannedEndDate: plannedEndDateRaw || null,

          days: estimatedDays,

          priority: priority || null,
          projectStage,

          projectCost,
          roi,

          platform,
          crNumbers,

          techFprTl:
            techFprTlInfo?.id || null,

          techFprTlName:
            techFprTlInfo?.name || techFprTl || null,

          businessFprTl,
          bsgFpr,

          brsFilename,
          dependencyOn,
          bsgRemarks,
          remarks
        }
      });
    });

    // --------------------------------------------------
    // 10. Summary
    // --------------------------------------------------

    const validRows = validatedRows.filter(
      row => row.status === "VALID"
    );

    const invalidRows = validatedRows.filter(
      row => row.status === "INVALID"
    );

    res.json({
      success: true,

      totalRows: validatedRows.length,
      validRows: validRows.length,
      invalidRows: invalidRows.length,

      newApplications: Array.from(
        newApplications.values()
      ),

      newModules: Array.from(
        newModules.values()
      ),

      rows: validatedRows
    });

  } catch (err) {
    console.error(
      "Bulk project validation failed:",
      err
    );

    res.status(500).json({
      success: false,
      error: err.message
    });

  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch (err) {
        console.error(err);
      }
    }
  }
};

const parseDate = (value) => {
  if (!value) return null;

  const date = new Date(value);

  if (isNaN(date.getTime())) {
    return null;
  }

  return new Date(
    Date.UTC(
      date.getFullYear(),
      date.getMonth(),
      date.getDate()
    )
  );
};

const formatBulkDate = (date) => {
  if (!date) return null;

  const d = new Date(date);

  if (isNaN(d.getTime())) {
    return null;
  }

  return `${d.getUTCFullYear()}-${String(
    d.getUTCMonth() + 1
  ).padStart(2, "0")}-${String(
    d.getUTCDate()
  ).padStart(2, "0")}`;
};

exports.confirmBulkProjects = async (req, res) => {
  let connection;

  try {
    // =========================================================
    // 1. FILE CHECK
    // =========================================================
    if (!req.file) {
      return res.status(400).json({
        error: "Excel file is required"
      });
    }

    // =========================================================
    // 2. READ EXCEL
    // =========================================================
    const workbook = XLSX.read(req.file.buffer, {
      type: "buffer",
      cellDates: true
    });

    const sheetName = workbook.SheetNames[0];

    if (!sheetName) {
      return res.status(400).json({
        error: "Excel file contains no worksheets"
      });
    }

    const sheet = workbook.Sheets[sheetName];

    const rows = XLSX.utils.sheet_to_json(sheet, {
      defval: "",
      raw: false
    });

    if (!rows.length) {
      return res.status(400).json({
        error: "Excel file contains no project rows"
      });
    }

    // =========================================================
    // 3. REVALIDATE THE SAME DATA
    // =========================================================
    //
    // IMPORTANT:
    // The confirm API performs the same validations that are
    // performed during the validation phase before inserting
    // anything into Oracle.
    //
    // =========================================================

    const applicationResults = await oracledb.getConnection();

    let validationConnection;

    try {
      validationConnection = applicationResults;

      // -------------------------------------------------------
      // Existing applications
      // -------------------------------------------------------
      const appResult = await validationConnection.execute(
        `SELECT id, name FROM applications`,
        {},
        {
          outFormat: oracledb.OUT_FORMAT_OBJECT
        }
      );

      const applicationMap = new Map();

      appResult.rows.forEach(row => {
        applicationMap.set(
          String(row.NAME).trim().toLowerCase(),
          row.ID
        );
      });

      // -------------------------------------------------------
      // Existing modules
      // -------------------------------------------------------
      const moduleResult = await validationConnection.execute(
        `
        SELECT id, name, application_id
        FROM modules
        `,
        {},
        {
          outFormat: oracledb.OUT_FORMAT_OBJECT
        }
      );

      const moduleMap = new Map();

      moduleResult.rows.forEach(row => {
        const key =
          `${row.APPLICATION_ID}|${String(row.NAME)
            .trim()
            .toLowerCase()}`;

        moduleMap.set(key, row.ID);
      });

      // -------------------------------------------------------
      // Existing projects
      // -------------------------------------------------------
      const projectResult = await validationConnection.execute(
        `
        SELECT LOWER(TRIM(name)) AS NAME
        FROM projects
        `,
        {},
        {
          outFormat: oracledb.OUT_FORMAT_OBJECT
        }
      );

      const existingProjectNames = new Set();

      projectResult.rows.forEach(row => {
        existingProjectNames.add(row.NAME);
      });

      const allowedPriorities = [
        "High",
        "Medium",
        "Low",
        "Regulatory"
      ];

      const allowedStages = [
        "BRS_Discussion",
        "Approach_Preparation",
        "Approach_Finalization",
        "Under_Development",
        "Under_QA",
        "Under_UAT",
        "UAT_Signoff",
        "Under_Preprod",
        "Preprod_Signoff",
        "Live",
        "Hold"
      ];

      const validationErrors = [];

      const excelProjectNames = new Set();

      // -------------------------------------------------------
      // Helper: parse date
      // -------------------------------------------------------
      const parseDate = (value) => {
        if (!value) return null;

        const dateObj = new Date(value);

        if (isNaN(dateObj.getTime())) {
          return null;
        }

        return dateObj;
      };

      // -------------------------------------------------------
      // Helper: number validation
      // -------------------------------------------------------
      const isValidNumber = (value) => {
        if (
          value === undefined ||
          value === null ||
          String(value).trim() === ""
        ) {
          return true;
        }

        return Number.isFinite(Number(value));
      };

      // -------------------------------------------------------
      // Validate every row
      // -------------------------------------------------------
      rows.forEach((row, index) => {

        const rowNumber = index + 2;
        const errors = [];

        const application =
          String(row["Application"] || "").trim();

        const module =
          String(row["Module"] || "").trim();

        const projectName =
          String(row["Project Name"] || "").trim();

        // -----------------------------------------------------
        // Required fields
        // -----------------------------------------------------
        if (!application) {
          errors.push("Application is required");
        }

        if (!module) {
          errors.push("Module is required");
        }

        if (!projectName) {
          errors.push("Project Name is required");
        }

        // -----------------------------------------------------
        // Duplicate project in Excel
        // -----------------------------------------------------
        const projectKey =
          projectName.toLowerCase();

        if (projectName) {

          if (excelProjectNames.has(projectKey)) {
            errors.push(
              "Duplicate Project Name in Excel"
            );
          }

          excelProjectNames.add(projectKey);

          // ---------------------------------------------------
          // Duplicate project in DB
          // ---------------------------------------------------
          if (existingProjectNames.has(projectKey)) {
            errors.push(
              "Project already exists in database"
            );
          }
        }

        // -----------------------------------------------------
        // Dates
        // -----------------------------------------------------
        const startDate =
          row["Start Date"];

        const plannedEndDate =
          row["Planned End Date"];

        const parsedStart =
          parseDate(startDate);

        const parsedEnd =
          parseDate(plannedEndDate);

        if (
          startDate &&
          !parsedStart
        ) {
          errors.push(
            "Invalid Start Date"
          );
        }

        if (
          plannedEndDate &&
          !parsedEnd
        ) {
          errors.push(
            "Invalid Planned End Date"
          );
        }

        if (
          parsedStart &&
          parsedEnd &&
          parsedEnd < parsedStart
        ) {
          errors.push(
            "Planned End Date cannot be before Start Date"
          );
        }

        // -----------------------------------------------------
        // Numeric fields
        // -----------------------------------------------------
        if (
          !isValidNumber(
            row["Estimated Days"]
          )
        ) {
          errors.push(
            "Estimated Days must be numeric"
          );
        }

        if (
          !isValidNumber(
            row["Project Cost"]
          )
        ) {
          errors.push(
            "Project Cost must be numeric"
          );
        }

        if (
          !isValidNumber(
            row["ROI"]
          )
        ) {
          errors.push(
            "ROI must be numeric"
          );
        }

        // -----------------------------------------------------
        // Priority
        // -----------------------------------------------------
        const priority =
          String(row["Priority"] || "").trim();

        if (
          priority &&
          !allowedPriorities.includes(priority)
        ) {
          errors.push(
            `Invalid Priority. Allowed values: ${allowedPriorities.join(", ")}`
          );
        }

        // -----------------------------------------------------
        // Project Stage
        // -----------------------------------------------------
        const projectStage =
          String(row["Project Stage"] || "").trim();

        if (
          projectStage &&
          !allowedStages.includes(projectStage)
        ) {
          errors.push(
            `Invalid Project Stage. Allowed values: ${allowedStages.join(", ")}`
          );
        }

        if (errors.length > 0) {
          validationErrors.push({
            row: rowNumber,
            projectName,
            errors
          });
        }
      });

      // -------------------------------------------------------
      // If validation failed, DO NOT INSERT ANYTHING
      // -------------------------------------------------------
      if (validationErrors.length > 0) {

        await validationConnection.close();
        validationConnection = null;

        return res.status(400).json({
          message: "Bulk upload validation failed",
          totalRows: rows.length,
          validRows:
            rows.length - validationErrors.length,
          invalidRows:
            validationErrors.length,
          errors: validationErrors
        });
      }
      await validationConnection.close();
      validationConnection = null;
    } catch (validationError) {

      if (validationConnection) {
        try {
          await validationConnection.close();
        } catch (e) {
          console.error(e);
        }
      }

      throw validationError;
    }

    // =========================================================
    // 4. START TRANSACTION
    // =========================================================
    connection = await oracledb.getConnection();

    // No autoCommit anywhere below.
    // Everything will be committed only at the end.

    const managerId =
      req.user.managerId || req.user.id;

    if (!managerId) {
      throw new Error(
        "Unable to determine manager ID for bulk upload"
      );
    }

    // =========================================================
    // 5. LOAD APPLICATIONS
    // =========================================================
    const applicationResult =
      await connection.execute(
        `
        SELECT id, name
        FROM applications
        `,
        {},
        {
          outFormat: oracledb.OUT_FORMAT_OBJECT
        }
      );

    const applicationMap = new Map();

    applicationResult.rows.forEach(row => {
      applicationMap.set(
        String(row.NAME)
          .trim()
          .toLowerCase(),
        row.ID
      );
    });

    // =========================================================
    // 6. LOAD MODULES
    // =========================================================
    const moduleResult =
      await connection.execute(
        `
        SELECT id, name, application_id
        FROM modules
        `,
        {},
        {
          outFormat: oracledb.OUT_FORMAT_OBJECT
        }
      );

    const moduleMap = new Map();

    moduleResult.rows.forEach(row => {

      const key =
        `${row.APPLICATION_ID}|${String(row.NAME)
          .trim()
          .toLowerCase()}`;

      moduleMap.set(
        key,
        row.ID
      );
    });

    // =========================================================
    // 7. COUNTERS
    // =========================================================
    let applicationsCreated = 0;
    let modulesCreated = 0;
    let projectsCreated = 0;

    // =========================================================
    // 8. PROCESS EACH PROJECT
    // =========================================================
    for (
      let index = 0;
      index < rows.length;
      index++
    ) {

      const row = rows[index];
      const rowNumber = index + 2;

      const applicationName =
        String(row["Application"] || "").trim();

      const moduleName =
        String(row["Module"] || "").trim();

      const projectName =
        String(row["Project Name"] || "").trim();

      // =======================================================
      // APPLICATION
      // =======================================================
      const applicationKey =
        applicationName.toLowerCase();

      let applicationId =
        applicationMap.get(applicationKey);

      if (!applicationId) {

        const applicationInsert =
          await connection.execute(
            `
            INSERT INTO applications (
              id,
              name
            )
            VALUES (
              applications_seq.NEXTVAL,
              :name
            )
            RETURNING id INTO :newId
            `,
            {
              name: applicationName,
              newId: {
                dir: oracledb.BIND_OUT,
                type: oracledb.NUMBER
              }
            },
            {
              autoCommit: false
            }
          );

        applicationId =
          applicationInsert.outBinds.newId[0];

        applicationMap.set(
          applicationKey,
          applicationId
        );

        applicationsCreated++;
      }

      // =======================================================
      // MODULE
      // =======================================================
      const moduleKey =
        `${applicationId}|${moduleName.toLowerCase()}`;

      let moduleId =
        moduleMap.get(moduleKey);

      if (!moduleId) {

        const moduleInsert =
          await connection.execute(
            `
            INSERT INTO modules (
              id,
              name,
              description,
              manager_id,
              application_id
            )
            VALUES (
              modules_seq.NEXTVAL,
              :name,
              :description,
              :managerId,
              :applicationId
            )
            RETURNING id INTO :newId
            `,
            {
              name: moduleName,
              description: null,
              managerId,
              applicationId,

              newId: {
                dir: oracledb.BIND_OUT,
                type: oracledb.NUMBER
              }
            },
            {
              autoCommit: false
            }
          );

        moduleId =
          moduleInsert.outBinds.newId[0];

        moduleMap.set(
          moduleKey,
          moduleId
        );

        modulesCreated++;
      }

      // =======================================================
      // DATES
      // =======================================================
      const validStart =
        parseDate(row["Start Date"]);

      const validEnd =
        parseDate(row["Planned End Date"]);

      const finalStartDate =
        validStart ||
        new Date(
          Date.UTC(
            new Date().getFullYear(),
            new Date().getMonth(),
            new Date().getDate()
          )
        );

      // =======================================================
      // MAN DAYS
      // =======================================================
      let manDaysValue = null;

      if (
        row["Estimated Days"] !== undefined &&
        row["Estimated Days"] !== null &&
        String(row["Estimated Days"]).trim() !== ""
      ) {
        manDaysValue =
          Number(row["Estimated Days"]);
      }

      if (
        manDaysValue === null &&
        validStart &&
        validEnd
      ) {

        const startDate =
          new Date(validStart);

        const endDate =
          new Date(validEnd);

        let count = 0;

        const currentDate =
          new Date(startDate);

        while (
          currentDate <= endDate
        ) {

          const day =
            currentDate.getDay();

          if (
            day !== 0 &&
            day !== 6
          ) {
            count++;
          }

          currentDate.setDate(
            currentDate.getDate() + 1
          );
        }

        manDaysValue = count;
      }

      // =======================================================
      // PROJECT STAGE
      // =======================================================
      const projectStage =
        String(
          row["Project Stage"] || ""
        ).trim() ||
        "BRS_Discussion";

      // =======================================================
      // ON TRACK STATUS
      // =======================================================
      const today =
        new Date();

      today.setHours(
        0,
        0,
        0,
        0
      );

      let onTrackStatus =
        "On Track";

      if (
        validEnd &&
        validEnd < today
      ) {
        onTrackStatus =
          "Delayed";
      }

      // =======================================================
      // SPRINT DATES
      // =======================================================
      let sprintStartDate = null;
      let sprintEndDate = null;

      if (
        projectStage ===
        "Under_Development"
      ) {

        sprintStartDate =
          new Date(
            Date.UTC(
              today.getFullYear(),
              today.getMonth(),
              today.getDate()
            )
          );

        sprintEndDate = null;

        if (
          !manDaysValue &&
          validEnd
        ) {

          const startDate =
            new Date(
              sprintStartDate
            );

          const endDate =
            new Date(validEnd);

          let count = 0;

          const currentDate =
            new Date(startDate);

          while (
            currentDate <= endDate
          ) {

            const day =
              currentDate.getDay();

            if (
              day !== 0 &&
              day !== 6
            ) {
              count++;
            }

            currentDate.setDate(
              currentDate.getDate() + 1
            );
          }

          manDaysValue = count;
        }
      }

      // =======================================================
      // NUMERIC VALUES
      // =======================================================
      const roiValue =
        String(row["ROI"] || "").trim() !== ""
          ? Number(row["ROI"])
          : null;

      const projectCostValue =
        String(row["Project Cost"] || "").trim() !== ""
          ? Number(row["Project Cost"])
          : null;

      // =======================================================
      // CR NUMBERS
      // =======================================================
      const crNumbers =
        String(
          row["CR Numbers"] || ""
        ).trim() || null;

      // =======================================================
      // INSERT PROJECT
      // =======================================================
      await connection.execute(
        `
        INSERT INTO projects (
          id,
          module_id,
          application_name,
          name,
          description,
          start_date,
          planned_end_date,
          manager_id,
          priority,
          project_stage,
          dependency_on,
          bsg_remarks,
          tech_fpr_tl,
          business_fpr_tl,
          bsg_fpr,
          platform,
          cr_numbers,
          roi,
          brs_filename,
          project_cost,
          sprint_start_date,
          sprint_end_date,
          man_days,
          on_track_status,
          remarks,
          team
        )
        VALUES (
          projects_seq.NEXTVAL,
          :moduleId,
          :applicationName,
          :name,
          :description,
          :startDate,
          :plannedEndDate,
          :managerId,
          :priority,
          :projectStage,
          :dependencyOn,
          :bsgRemarks,
          :techFprTl,
          :businessFprTl,
          :bsgFpr,
          :platform,
          :crNumbers,
          :roi,
          :brsFilename,
          :projectCost,
          :sprintStartDate,
          :sprintEndDate,
          :manDays,
          :onTrackStatus,
          :remarks,
          :team
        )
        `,
        {
          moduleId,
          applicationName,
          name: projectName,

          description:
            String(
              row["Description"] || ""
            ).trim() || null,

          startDate:
            finalStartDate,

          plannedEndDate:
            validEnd,

          managerId,

          priority:
            String(
              row["Priority"] || ""
            ).trim() || null,

          projectStage,

          dependencyOn:
            String(
              row["Dependencies"] || ""
            ).trim() || null,

          bsgRemarks:
            String(
              row["BSG Remarks"] || ""
            ).trim() || null,

          techFprTl:
            String(
              row["Tech FPR TL"] || ""
            ).trim() || null,

          businessFprTl:
            String(
              row["Business FPR TL"] || ""
            ).trim() || null,

          bsgFpr:
            String(
              row["BSG FPR"] || ""
            ).trim() || null,

          platform:
            String(
              row["Platform"] || ""
            ).trim() || null,

          crNumbers,

          roi:
            roiValue,

          brsFilename:
            String(
              row["BRS Filename"] || ""
            ).trim() || null,

          projectCost:
            projectCostValue,

          sprintStartDate,
          sprintEndDate,
          manDays: manDaysValue,
          onTrackStatus,

          remarks:
            String(
              row["Remarks"] || ""
            ).trim() || null,

          team:
            String(
              row["Team"] || ""
            ).trim() || null
        },
        {
          autoCommit: false
        }
      );

      projectsCreated++;
    }

    // =========================================================
    // 9. COMMIT
    // =========================================================
    await connection.commit();

    // =========================================================
    // 10. SUCCESS
    // =========================================================
    return res.status(200).json({
      message:
        "Bulk project upload completed successfully",

      applicationsCreated,
      modulesCreated,
      projectsCreated
    });

  } catch (err) {

    console.error(
      "Bulk project upload failed:",
      err
    );

    // =========================================================
    // ROLLBACK EVERYTHING
    // =========================================================
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error(
          "Rollback failed:",
          rollbackErr
        );
      }
    }

    return res.status(400).json({
      error: err.message
    });

  } finally {

    if (connection) {
      try {
        await connection.close();
      } catch (closeErr) {
        console.error(
          "Connection close failed:",
          closeErr
        );
      }
    }
  }
};
